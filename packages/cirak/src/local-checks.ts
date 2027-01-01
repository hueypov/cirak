import { Effect } from "effect";
import { execute, firstRedOnMain, type OnMain, type Retried, retriedOf, waitFor, withCleanCopy } from "./check.ts";
import type { Config } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import { type Base, fetchPr, headOf } from "./local.ts";

type Result = { readonly name: string; readonly state: "green" | "red" };
export type LocalRun = {
  readonly asked: string;
  readonly at: string | null;
  /** One result per check: the second run's when it finished, else the first's. */
  readonly results: ReadonlyArray<Result>;
  readonly why?: string;
  readonly statusWarning?: string;
} & Retried;
export type Verdict = "green" | "red" | "pending" | "stuck";

export const localAt = (runs: ReadonlyArray<LocalRun>, head: string): Verdict => {
  const latest = runs.findLast((run) => run.asked === head && run.at === head);
  if (!latest?.results.length) return "pending";
  return latest.results.some((result) => result.state === "red") ? "red" : "green";
};

const missing = (asked: string, why: string): LocalRun => ({ asked, at: null, results: [], why });

type Command = Config["checks"][number];
type NoVerdict = { readonly why: string };

/**
 * Hands `use` a way to run commands in a fresh copy at `head`, in the clean environment of check.ts. The
 * copy is not installed: install belongs to the verdict here, so it runs like the checks do.
 */
const inCleanCopy = <A>(
  root: string,
  head: string,
  config: Config,
  use: (run: (command: Command) => Promise<Result | NoVerdict>) => Promise<A>,
  stop?: AbortSignal,
): Promise<A | NoVerdict> =>
  withCleanCopy(root, head, { ...config, install: [] }, async ({ at: copy, env }): Promise<A | NoVerdict> => {
    if (headOf(copy) !== head) return { why: "Worktree is at a different commit before checks" };
    return use(async ({ name, run }) => {
      const { ended } = await execute(copy, run, { env, seconds: config.within, most: null, kill: "SIGKILL" }, stop);
      if (ended._tag === "TimedOut") return { why: `${name} timed out after ${config.within}s` };
      if (ended._tag === "NotStarted") return { why: `Could not start ${name}: ${ended.why}` };
      if (ended._tag === "Killed") return { why: `${name} stopped by ${ended.signal ?? "an unknown signal"}` };
      if (headOf(copy) !== head) return { why: `Worktree changed commit during ${name}` };
      return { name, state: ended.code === 0 ? "green" : "red" };
    });
  }, stop);

/**
 * Runs the install and every check at `head`: for `cirak check`, and at the merge of a commit for which the lane holds no
 * clean pass that covers the checks set now (`watchCi`). A check that fails runs once more in a fresh copy, as in check.ts.
 */
export const runLocal = async (root: string, pr: number, head: string, config: Config, stop?: AbortSignal): Promise<LocalRun> => {
  const retried: Array<string> = [];
  const noVerdict = (why: string): LocalRun => ({ ...missing(head, why), ...retriedOf(retried) });
  try {
    if (!config.checks.length) return noVerdict("No checks configured in [[checks.run]]");
    const fetched = fetchPr(root, pr);
    if (fetched !== head) return noVerdict(`PR #${pr} moved to ${fetched} before checks`);
    const install: Command | null = config.install.length ? { name: "install", run: config.install } : null;
    const again = (check: Command) =>
      inCleanCopy(root, head, config, async (run) => {
        const installed = install && (await run(install));
        if (installed && "why" in installed) return installed;
        if (installed?.state === "red") return { why: "install failed" };
        retried.push(check.name);
        return run(check);
      }, stop);
    const results = await inCleanCopy(root, head, config, async (run) => {
      const done: Array<Result> = [];
      const installed = install && (await run(install));
      if (installed) {
        if ("why" in installed) return installed;
        done.push(installed);
        if (installed.state === "red") return done;
      }
      for (const check of config.checks) {
        const first = await run(check);
        if ("why" in first) return first;
        const last = first.state === "red" ? await again(check) : first;
        done.push("why" in last ? first : last);
      }
      return done;
    }, stop);
    return "why" in results ? noVerdict(results.why) : { asked: head, at: head, results, ...retriedOf(retried) };
  } catch (error) {
    return noVerdict(`Could not check PR #${pr}: ${error instanceof Error ? error.message : String(error)}`);
  }
};

/**
 * Tries what is red in `run`, a run of `runLocal` with `config`, on `base`, the lane's (missing: the default branch). A red install is the first
 * result and the only red one; there it runs as a check of its own, since a copy's install step only says it could not run.
 */
export const redOnMain = (root: string, { results }: LocalRun, config: Config, stop?: AbortSignal, base?: Base): Promise<OnMain> => {
  const [first] = results;
  if (config.install.length && first?.name === "install" && first.state === "red")
    return firstRedOnMain(root, [{ name: "install", run: config.install }], { ...config, install: [] }, "clean", stop, base);
  const red = new Set(results.filter((result) => result.state === "red").map((result) => result.name));
  return firstRedOnMain(root, config.checks.filter((check) => red.has(check.name)), config, "clean", stop, base);
};

/** The run a clean pass before review stands for: every check in `config` green at `head`. Only for a pass known to cover them (`passedClean`). */
export const passedAt = (head: string, config: Config): LocalRun => ({
  asked: head,
  at: head,
  results: config.checks.map(({ name }) => ({ name, state: "green" })),
});

/**
 * Shows `run`'s verdict at `head` as the PR's `cirak/checks` status.
 * why: unlike tea, show the owner the result on the PR. Delivery is optional and never supplies merge evidence.
 */
export const reportRun = (repo: Repo, head: string, run: LocalRun) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    if (!forge.postStatus) return run;
    const passed = localAt([run], head) === "green";
    return yield* forge.postStatus(repo, head, {
      context: "cirak/checks",
      state: passed ? "success" : "failure",
      description: passed ? "Local checks passed" : "Local checks failed",
    }).pipe(Effect.match({
      onFailure: (error): LocalRun => ({ ...run, statusWarning: `Could not post cirak/checks: ${error.why}` }),
      onSuccess: () => run,
    }));
  });

export const checkHead = (root: string, repo: Repo, pr: number, head: string, config: Config) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const run = yield* waitFor((stop) => runLocal(root, pr, head, config, stop));
    if (run.at === null) return run;
    const problem = yield* forge.pr(repo, pr).pipe(Effect.match({
      onFailure: (error) => `Could not verify PR #${pr}: ${error.why}`,
      onSuccess: (current) => current.head === head ? null : `PR #${pr} moved to ${current.head} during checks`,
    }));
    if (problem) return { ...missing(head, problem), ...retriedOf(run.retried) };
    return yield* reportRun(repo, head, run);
  });
