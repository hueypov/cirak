import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { withCopy } from "./check.ts";
import type { Config } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import { fetchPr, headOf } from "./local.ts";

type Result = { readonly name: string; readonly state: "green" | "red" };
export type LocalRun = { readonly asked: string; readonly at: string | null; readonly results: ReadonlyArray<Result> };
export type Verdict = "green" | "red" | "pending" | "stuck";

export const localAt = (runs: ReadonlyArray<LocalRun>, head: string): Verdict => {
  const latest = runs.findLast((run) => run.asked === head && run.at === head);
  if (!latest?.results.length) return "pending";
  return latest.results.some((result) => result.state === "red") ? "red" : "green";
};

const missing = (asked: string): LocalRun => ({ asked, at: null, results: [] });

export const runLocal = (root: string, pr: number, head: string, config: Config): LocalRun => {
  try {
    if (!config.checks.length || fetchPr(root, pr) !== head) return missing(head);
    // Install belongs to the verdict here, so run it alongside the checks under the same clean environment.
    const run = withCopy(root, head, { ...config, install: [] }, (copy): LocalRun => {
      if (headOf(copy) !== head) return missing(head);
      const home = join(copy, "..", "home");
      mkdirSync(home);
      const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home, CI: "1", GIT_TERMINAL_PROMPT: "0" };
      const results: Result[] = [];
      const install = { name: "install", run: config.install };
      const commands = config.install.length ? [install, ...config.checks] : config.checks;
      for (const command of commands) {
        const [bin, ...args] = command.run;
        const done = spawnSync(bin!, args, { cwd: copy, env, stdio: "ignore", timeout: config.within * 1000, killSignal: "SIGKILL" });
        if (done.error || done.status === null || headOf(copy) !== head) return missing(head);
        results.push({ name: command.name, state: done.status === 0 ? "green" : "red" });
        if (command === install && done.status !== 0) break;
      }
      return { asked: head, at: head, results };
    });
    return "_tag" in run ? missing(head) : run;
  } catch {
    return missing(head);
  }
};

export const checkHead = (root: string, repo: Repo, pr: number, head: string, config: Config) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const run = runLocal(root, pr, head, config);
    if (run.at === null) return run;
    const current = yield* forge.pr(repo, pr).pipe(Effect.catch(() => Effect.succeed(null)));
    if (current?.head !== head) return missing(head);

    // why: unlike tea, show the owner the result on the PR. Delivery is optional and never supplies merge evidence.
    if (forge.postStatus) {
      const passed = localAt([run], head) === "green";
      yield* forge.postStatus(repo, head, {
        context: "cirak/checks",
        state: passed ? "success" : "failure",
        description: passed ? "Local checks passed" : "Local checks failed",
      }).pipe(Effect.ignore);
    }
    return run;
  });
