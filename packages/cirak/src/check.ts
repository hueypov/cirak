/**
 * Runs a repo's checks at one commit, in a fresh worktree of it, with no agent. The lane's Check step and
 * `cirak check` both come here.
 *
 * A check that fails runs once more at the same commit, in a fresh copy: a busy machine alone can make one fail. If it
 * passes then, it counts as passed. A check stopped at the time limit gets no second run.
 *
 * A check that fails at a PR's head is then run on the tip of the lane's base (the default branch, unless the lane was
 * started on another one), under the same rule. If it fails there too,
 * the PR did not break it: the answer is `MainRed`, and the lane stops for a person instead of spending a fix round on it.
 * A check that is red at the merge is tried there too (`firstRedOnMain`), and stops the lane in the same way. So four
 * steps can stop on it: the checks before the work's review, the checks before the review of the rule changes, the merge
 * of the work and the merge of the rule changes. Before each of these stops, work.ts looks whether the base still sets
 * that check with the same command (`stopOnMainRed`).
 * Only a command that ran to its own end there and failed is red there. With any other end (it could not start, was killed
 * or timed out, its install failed, or there was no copy or no fetch) there is no answer: the red stays the PR's, and
 * the result says why it was not compared. At the PR's head, a command that could not start or was killed is a failure.
 *
 * The lane's runs are clean (`checkAt`): the install and every check get an empty home and only a few variables, and a
 * command that moves its copy to another commit gives no result. The merge trusts such a pass at the same commit when it
 * covers the checks and install set then, and runs the checks itself (local-checks.ts) only when the lane holds none that
 * does. `checkPr` keeps çırak's own environment.
 *
 * Long commands never block the process: `next` renews the lane's lock beside them (lock.ts). Each function here takes
 * a `stop` signal and hands it to its commands; `waitFor` ties that signal to an Effect's interruption.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { Effect, Schema } from "effect";
import { type Base, baseName, fetchBase, fetchPr, MAIN } from "./local.ts";
import { stopLeftIn } from "./strays.ts";
import { Report } from "./testwriter.ts";
import { dropXcodeBuilds } from "./xcode.ts";

type Check = Config["checks"][number];

/** The names of the checks that ran a second time, in order. Left out when none did. */
export type Retried = { readonly retried?: readonly [string, ...string[]] };

/** `names` as the field, each once. */
export const retriedOf = (names: ReadonlyArray<string> = []): Retried => {
  const [first, ...rest] = new Set(names);
  return first === undefined ? {} : { retried: [first, ...rest] };
};

export type CheckResult = (
  | { readonly _tag: "Green"; readonly ran: ReadonlyArray<string> }
  /**
   * A check failed at the PR's head and is not red on its base: the PR's to fix.
   * `notCompared`: why the check gave no answer on the base. Left out when it was compared.
   */
  | { readonly _tag: "Red"; readonly name: string; readonly output: string; readonly notCompared?: string }
  /** A check fails on the base too: no fix to the PR can make it pass. */
  | { readonly _tag: "MainRed"; readonly name: string; readonly output: string }
  /** The checks could not run at all: no commit, no install, a timeout. */
  | { readonly _tag: "Broken"; readonly why: string }
) & Retried;

const TAIL = 80;
const tail = (text: string) => text.split("\n").slice(-TAIL).join("\n").trim();

const git = (root: string, ...args: ReadonlyArray<string>) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });

/** How a command ended. */
export type Ended =
  | { readonly _tag: "Exited"; readonly code: number }
  /** By a signal çırak did not send, or for printing more than `most`. */
  | { readonly _tag: "Killed"; readonly signal: NodeJS.Signals | null }
  | { readonly _tag: "TimedOut" }
  | { readonly _tag: "NotStarted"; readonly why: string };

/** How long a command that is told to stop may take before it is killed. */
const GRACE_MS = 2_000;

/**
 * Runs one command without blocking the process, and answers once it has ended. `most`: the bytes of output it may
 * print before it is stopped; null keeps no output. Rejects only when `stop` fires, and then after the command ended.
 */
export const execute = (
  cwd: string,
  command: ReadonlyArray<string>,
  how: { readonly env: NodeJS.ProcessEnv; readonly seconds: number | null; readonly most: number | null; readonly kill?: NodeJS.Signals },
  stop?: AbortSignal,
): Promise<{ readonly ended: Ended; readonly stdout: string; readonly stderr: string }> =>
  new Promise((resolve, reject) => {
    stop?.throwIfAborted();
    const [bin, ...args] = command;
    const out: Array<Buffer> = [];
    const err: Array<Buffer> = [];
    const answer = (ended: Ended) => resolve({ ended, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    const pipe = how.most === null ? "ignore" : "pipe";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin!, args, { cwd, env: how.env, stdio: ["ignore", pipe, pipe] });
    } catch (e) {
      return answer({ _tag: "NotStarted", why: e instanceof Error ? e.message : String(e) });
    }

    let timedOut = false;
    let killing: NodeJS.Timeout | undefined;
    const end = () => {
      if (killing !== undefined) return;
      child.kill(how.kill ?? "SIGTERM");
      killing = setTimeout(() => child.kill("SIGKILL"), GRACE_MS);
      // why: a process the command left behind may hold these open, and the command's end would never be told.
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const limit =
      how.seconds === null
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            end();
          }, how.seconds * 1000);
    stop?.addEventListener("abort", end, { once: true });
    const over = () => {
      clearTimeout(limit);
      clearTimeout(killing);
      stop?.removeEventListener("abort", end);
    };

    let printed = 0;
    const keep = (into: Array<Buffer>) => (chunk: Buffer) => {
      into.push(chunk);
      printed += chunk.length;
      if (how.most !== null && printed > how.most) end();
    };
    child.stdout?.on("data", keep(out));
    child.stderr?.on("data", keep(err));
    child.on("error", (e) => {
      // A child that runs has a pid: an error of it is a signal that could not be sent, and its end is still to come.
      if (child.pid !== undefined) return;
      over();
      answer({ _tag: "NotStarted", why: e.message });
    });
    child.on("close", (code, signal) => {
      if (child.pid === undefined) return;
      over();
      if (stop?.aborted) return reject(stop.reason);
      answer(timedOut ? { _tag: "TimedOut" } : code === null ? { _tag: "Killed", signal } : { _tag: "Exited", code });
    });
  });

/**
 * Waits for `work`, which runs long commands. When the waiting fiber is interrupted, `work` is told to stop, and the
 * interruption goes on only once it has: its command has ended and its copy is gone.
 */
export const waitFor = <A>(work: (stop: AbortSignal) => Promise<A>): Effect.Effect<A> =>
  Effect.callback<A>((resume) => {
    const stop = new AbortController();
    const done = work(stop.signal).then(
      (a) => resume(Effect.succeed(a)),
      (e) => resume(Effect.die(e)),
    );
    return Effect.promise(() => {
      stop.abort();
      return done;
    });
  });

/** Çırak's own environment, for the runs that are not clean. */
const ownEnv = (): NodeJS.ProcessEnv => ({ ...process.env, CI: "1" });

/** What a clean run gives its commands: `home`, and nothing else of the owner's. */
const cleanEnv = (home: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  TMPDIR: process.env.TMPDIR,
  HOME: home,
  CI: "1",
  GIT_TERMINAL_PROMPT: "0",
});

/** Why a command did not run to its own end, or null when it did. A timeout is told apart by `timedOut`. */
const cutShort = (ended: Ended): string | null => {
  if (ended._tag === "NotStarted") return `could not start: ${ended.why}`;
  if (ended._tag === "Killed") return `killed by ${ended.signal ?? "an unknown signal"}`;
  return null;
};

export const run = async (cwd: string, command: ReadonlyArray<string>, seconds: number, stop?: AbortSignal, env = ownEnv()) => {
  const done = await execute(cwd, command, { env, seconds, most: 64 * 1024 * 1024 }, stop);
  const unfinished = cutShort(done.ended);
  const output = tail(`${done.stdout}\n${done.stderr}`) || (done.ended._tag === "NotStarted" && unfinished) || "(no output)";
  if (done.ended._tag === "TimedOut") return { ok: false, timedOut: true, unfinished, output: `stopped after ${seconds}s\n${output}` };
  return { ok: done.ended._tag === "Exited" && done.ended.code === 0, timedOut: false, unfinished, output };
};

export type Run = (
  | { readonly _tag: "Passed" }
  /** `unfinished`: why the command did not run to its own end (it could not start, or was killed). Null when it did. */
  | { readonly _tag: "Failed"; readonly check: Check; readonly output: string; readonly unfinished: string | null }
  | { readonly _tag: "Broken"; readonly why: string }
) & Retried;

/** A throwaway worktree, and the environment its commands run in. */
type Copy = { readonly at: string; readonly env: NodeJS.ProcessEnv };
type Broken = { readonly _tag: "Broken"; readonly why: string };

/** Whether a copy's commands run in the clean environment or in çırak's own. */
type Room = "clean" | "own";

/** Why the result of `name`, which just ran in a clean copy, does not count: it moved the copy off `commit`. Else null. */
const movedBy = (name: string, copy: Copy, commit: string): Broken | null => {
  const now = git(copy.at, "rev-parse", "HEAD").stdout?.trim();
  return now === commit ? null : { _tag: "Broken", why: `${name} moved its copy to another commit (${now || "unreadable"}, not ${commit}), so its result does not count` };
};

/**
 * Runs `use` in a throwaway worktree at `commit`, after the repo's install; removes the worktree after, and the build
 * folders Xcode made for it. Stopped by `stop`, it first ends what the stopped command left running in the worktree.
 */
const inCopy = async <A>(
  root: string,
  commit: string,
  config: Config,
  room: Room,
  use: (copy: Copy) => Promise<A>,
  stop?: AbortSignal,
): Promise<A | Broken> => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-check-"));
  const at = join(dir, "copy");
  const home = join(dir, "home");
  try {
    const added = git(root, "worktree", "add", "--detach", "--quiet", at, commit);
    if (added.status !== 0) return { _tag: "Broken", why: `could not make a worktree: ${tail(added.stderr)}` };
    if (room === "clean") mkdirSync(home);
    const copy: Copy = { at, env: room === "clean" ? cleanEnv(home) : ownEnv() };
    if (config.install.length > 0) {
      const installed = await run(at, config.install, config.within, stop, copy.env);
      if (!installed.ok) return { _tag: "Broken", why: `install failed (${config.install.join(" ")}):\n${installed.output}` };
      const moved = room === "clean" ? movedBy("install", copy, commit) : null;
      if (moved) return moved;
    }
    return await use(copy);
  } finally {
    if (stop?.aborted) stopLeftIn([at]);
    dropXcodeBuilds([at]);
    git(root, "worktree", "remove", "--force", at);
    rmSync(dir, { recursive: true, force: true });
  }
};

/** Runs `use` in a throwaway copy at `commit`, after the install, in çırak's own environment. */
export const withCopy = <A>(root: string, commit: string, config: Config, use: (copy: string) => Promise<A>, stop?: AbortSignal): Promise<A | Broken> =>
  inCopy(root, commit, config, "own", (copy) => use(copy.at), stop);

/** The same with the clean environment, which `use` gets for its own commands. */
export const withCleanCopy = <A>(root: string, commit: string, config: Config, use: (copy: Copy) => Promise<A>, stop?: AbortSignal): Promise<A | Broken> =>
  inCopy(root, commit, config, "clean", use, stop);

/** Runs one check in `copy`, once. */
const runIn = async (copy: Copy, commit: string, check: Check, config: Config, room: Room, stop?: AbortSignal): Promise<Run> => {
  const result = await run(copy.at, check.run, config.within, stop, copy.env);
  if (result.timedOut) return { _tag: "Broken", why: `${check.name} ${result.output}` };
  const moved = room === "clean" ? movedBy(check.name, copy, commit) : null;
  if (moved) return moved;
  if (!result.ok) return { _tag: "Failed", check, output: `${check.name} failed (${check.run.join(" ")}):\n${result.output}`, unfinished: result.unfinished };
  return { _tag: "Passed" };
};

/**
 * Installs and runs `checks` at `commit` in a throwaway worktree, stopping at the first that fails twice. The second
 * run has a worktree of its own; when it could not finish, the first failure stands.
 */
const runAt = (root: string, commit: string, checks: ReadonlyArray<Check>, config: Config, room: Room, stop?: AbortSignal): Promise<Run> =>
  inCopy(root, commit, config, room, async (copy): Promise<Run> => {
    const retried: Array<string> = [];
    for (const check of checks) {
      let result = await runIn(copy, commit, check, config, room, stop);
      if (result._tag === "Failed") {
        const second = await inCopy(root, commit, config, room, (fresh) => {
          retried.push(check.name);
          return runIn(fresh, commit, check, config, room, stop);
        }, stop);
        if (second._tag !== "Broken") result = second;
      }
      if (result._tag !== "Passed") return { ...result, ...retriedOf(retried) };
    }
    return { _tag: "Passed", ...retriedOf(retried) };
  }, stop);

/** Runs one check at `sha`, a commit in the project's git, with the repo's install first, in the clean environment: what `cirak share` asks of each commit. */
export const runCheck = (root: string, sha: string, check: Check, config: Config, stop?: AbortSignal): Promise<Run> => runAt(root, sha, [check], config, "clean", stop);

/** Checks that gave no answer on the base, and why. */
export type NotCompared = { readonly names: ReadonlyArray<string>; readonly why: string };

/** The first check that is red on the base, or null; the ones tried that gave no answer there; and the ones that needed a second run there. */
export type OnMain = {
  readonly red: { readonly name: string; readonly output: string } | null;
  readonly notCompared: ReadonlyArray<NotCompared>;
} & Retried;

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Tries `checks`, which were red at a PR's head, on `base`'s tip, one at a time, in `room`. Stops at the
 * first that is red there: its last run that counts ran to its own end and failed. Anything else that is not a pass is
 * no answer, and the next check is still tried. Rejects only when `stop` fires.
 */
export const firstRedOnMain = async (root: string, checks: ReadonlyArray<Check>, config: Config, room: Room, stop?: AbortSignal, base: Base = MAIN): Promise<OnMain> => {
  let main: string;
  try {
    main = fetchBase(root, base);
  } catch (e) {
    return { red: null, notCompared: [{ names: checks.map((check) => check.name), why: `could not fetch ${baseName(base)}: ${messageOf(e)}` }] };
  }
  const retried: Array<string> = [];
  const notCompared: Array<NotCompared> = [];
  for (const check of checks) {
    const result = await runAt(root, main, [check], config, room, stop).catch((e: unknown): Run => {
      if (stop?.aborted) throw e;
      return { _tag: "Broken", why: messageOf(e) };
    });
    retried.push(...(result.retried ?? []));
    if (result._tag === "Broken") notCompared.push({ names: [check.name], why: result.why });
    if (result._tag === "Failed") {
      if (result.unfinished === null) return { red: { name: check.name, output: result.output }, notCompared, ...retriedOf(retried) };
      notCompared.push({ names: [check.name], why: result.unfinished });
    }
  }
  return { red: null, notCompared, ...retriedOf(retried) };
};

/** For `cirak check` with no `[checks] github`: fetches PR `pr`'s head from `origin` and runs the checks there, in çırak's own environment. `sha` is the head the caller expects. */
export const checkPr = async (root: string, pr: number, sha: string, config: Config, stop?: AbortSignal): Promise<CheckResult> => {
  let head: string;
  try {
    head = fetchPr(root, pr);
  } catch (e) {
    return { _tag: "Broken", why: `could not fetch PR #${pr}: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (head !== sha) return { _tag: "Broken", why: `PR #${pr} is at ${head}, not ${sha}` };
  return checksAt(root, sha, config, "own", stop);
};

/** The lane's checks before review, at `sha`, a commit in the project's git. Always in the clean environment. */
export const checkAt = (root: string, sha: string, config: Config, stop?: AbortSignal, base: Base = MAIN): Promise<CheckResult> => checksAt(root, sha, config, "clean", stop, base);

/** Runs the checks at `sha`; one that fails twice is run on `base`'s tip, in the same `room`. */
const checksAt = async (root: string, sha: string, config: Config, room: Room, stop?: AbortSignal, base: Base = MAIN): Promise<CheckResult> => {
  if (config.checks.length === 0) return { _tag: "Broken", why: "no checks are set in .cirak.toml ([[checks.run]])" };

  const atHead = await runAt(root, sha, config.checks, config, room, stop);
  switch (atHead._tag) {
    case "Passed":
      return { _tag: "Green", ran: config.checks.map((c) => c.name), ...retriedOf(atHead.retried) };
    case "Broken":
      return atHead;
    case "Failed": {
      const { name } = atHead.check;
      const { red, notCompared: [missed], ...onMain } = await firstRedOnMain(root, [atHead.check], config, room, stop, base);
      const retried = retriedOf([...(atHead.retried ?? []), ...(onMain.retried ?? [])]);
      return red
        ? { _tag: "MainRed", ...red, ...retried }
        : { _tag: "Red", name, output: atHead.output, ...(missed && { notCompared: missed.why }), ...retried };
    }
  }
};

/** The repo's tests in a copy, as `[tests] run` runs them: vitest's JSON report, and whether they all passed. */
export type Tested =
  | { readonly _tag: "Ran"; readonly green: boolean; readonly report: Report; readonly output: string }
  | { readonly _tag: "Broken"; readonly why: string };

const decodeReport = Schema.decodeUnknownSync(Schema.fromJsonString(Report));

/** Where `{out}` points: vitest's JSON report, in the copy. */
const REPORT = ".cirak-tests.json";

/** Runs `[tests] run` in `copy` and reads its report. A run that wrote no report, or one that is not vitest's, is broken. */
export const testsIn = async (copy: string, config: Config, stop?: AbortSignal): Promise<Tested> => {
  if (config.tests.run === null) return { _tag: "Broken", why: "no test command is set ([tests] run in .cirak.toml)" };
  const out = join(copy, REPORT);
  rmSync(out, { force: true });
  const ran = await run(copy, config.tests.run.map((word) => word.replaceAll("{out}", out)), config.within, stop);
  if (ran.timedOut) return { _tag: "Broken", why: `the tests ${ran.output}` };
  try {
    return { _tag: "Ran", green: ran.ok, report: decodeReport(readFileSync(out, "utf8")), output: ran.output };
  } catch (e) {
    return { _tag: "Broken", why: `the tests wrote no vitest JSON report at {out} (${e instanceof Error ? e.message.split("\n")[0] : e}):\n${ran.output}` };
  }
};

/** Runs the repo's tests at `sha` in a throwaway copy, after the install. */
export const testsAt = (root: string, sha: string, config: Config, stop?: AbortSignal): Promise<Tested> =>
  withCopy(root, sha, config, (copy) => testsIn(copy, config, stop), stop);
