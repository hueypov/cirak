import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { execute, waitFor, withCopy } from "./check.ts";
import type { Config } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import { fetchPr, headOf } from "./local.ts";

type Result = { readonly name: string; readonly state: "green" | "red" };
export type LocalRun = {
  readonly asked: string;
  readonly at: string | null;
  readonly results: ReadonlyArray<Result>;
  readonly why?: string;
  readonly statusWarning?: string;
};
export type Verdict = "green" | "red" | "pending" | "stuck";

export const localAt = (runs: ReadonlyArray<LocalRun>, head: string): Verdict => {
  const latest = runs.findLast((run) => run.asked === head && run.at === head);
  if (!latest?.results.length) return "pending";
  return latest.results.some((result) => result.state === "red") ? "red" : "green";
};

const missing = (asked: string, why: string): LocalRun => ({ asked, at: null, results: [], why });

export const runLocal = async (root: string, pr: number, head: string, config: Config, stop?: AbortSignal): Promise<LocalRun> => {
  try {
    if (!config.checks.length) return missing(head, "No checks configured in [[checks.run]]");
    const fetched = fetchPr(root, pr);
    if (fetched !== head) return missing(head, `PR #${pr} moved to ${fetched} before checks`);
    // Install belongs to the verdict here, so run it alongside the checks under the same clean environment.
    const run = await withCopy(root, head, { ...config, install: [] }, async (copy): Promise<LocalRun> => {
      if (headOf(copy) !== head) return missing(head, "Worktree is at a different commit before checks");
      const home = join(copy, "..", "home");
      mkdirSync(home);
      const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home, CI: "1", GIT_TERMINAL_PROMPT: "0" };
      const results: Result[] = [];
      const install = { name: "install", run: config.install };
      const commands = config.install.length ? [install, ...config.checks] : config.checks;
      for (const command of commands) {
        const { ended } = await execute(copy, command.run, { env, seconds: config.within, most: null, kill: "SIGKILL" }, stop);
        if (ended._tag === "TimedOut") return missing(head, `${command.name} timed out after ${config.within}s`);
        if (ended._tag === "NotStarted") return missing(head, `Could not start ${command.name}: ${ended.why}`);
        if (ended._tag === "Killed") return missing(head, `${command.name} stopped by ${ended.signal ?? "an unknown signal"}`);
        if (headOf(copy) !== head) return missing(head, `Worktree changed commit during ${command.name}`);
        results.push({ name: command.name, state: ended.code === 0 ? "green" : "red" });
        if (command === install && ended.code !== 0) break;
      }
      return { asked: head, at: head, results };
    }, stop);
    return "_tag" in run ? missing(head, run.why) : run;
  } catch (error) {
    return missing(head, `Could not check PR #${pr}: ${error instanceof Error ? error.message : String(error)}`);
  }
};

export const checkHead = (root: string, repo: Repo, pr: number, head: string, config: Config) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const run = yield* waitFor((stop) => runLocal(root, pr, head, config, stop));
    if (run.at === null) return run;
    const problem = yield* forge.pr(repo, pr).pipe(Effect.match({
      onFailure: (error) => `Could not verify PR #${pr}: ${error.why}`,
      onSuccess: (current) => current.head === head ? null : `PR #${pr} moved to ${current.head} during checks`,
    }));
    if (problem) return missing(head, problem);

    // why: unlike tea, show the owner the result on the PR. Delivery is optional and never supplies merge evidence.
    if (forge.postStatus) {
      const passed = localAt([run], head) === "green";
      return yield* forge.postStatus(repo, head, {
        context: "cirak/checks",
        state: passed ? "success" : "failure",
        description: passed ? "Local checks passed" : "Local checks failed",
      }).pipe(Effect.match({
        onFailure: (error): LocalRun => ({ ...run, statusWarning: `Could not post cirak/checks: ${error.why}` }),
        onSuccess: () => run,
      }));
    }
    return run;
  });
