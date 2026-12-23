/**
 * Runs a repo's checks at one commit, in a fresh worktree of it, with no agent. The lane's Check step and
 * `cirak check` both come here.
 *
 * A check that fails at a PR's head is run again on the default branch's tip. If it fails there too, the PR did not
 * break it: the answer is `MainRed`, and the lane stops for a person instead of spending a fix round on it.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { Schema } from "effect";
import { fetchBase, fetchPr } from "./local.ts";
import { Report } from "./testwriter.ts";
import { dropXcodeBuilds } from "./xcode.ts";

type Check = Config["checks"][number];

export type CheckResult =
  | { readonly _tag: "Green"; readonly ran: ReadonlyArray<string> }
  /** A check failed at the PR's head and passes on the default branch: the PR's to fix. */
  | { readonly _tag: "Red"; readonly name: string; readonly output: string }
  /** A check fails on the default branch too: no fix to the PR can make it pass. */
  | { readonly _tag: "MainRed"; readonly name: string; readonly output: string }
  /** The checks could not run at all: no commit, no install, a timeout. */
  | { readonly _tag: "Broken"; readonly why: string };

const TAIL = 80;
const tail = (text: string) => text.split("\n").slice(-TAIL).join("\n").trim();

const git = (root: string, ...args: ReadonlyArray<string>) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });

export const run = (cwd: string, command: ReadonlyArray<string>, seconds: number) => {
  const [bin, ...args] = command;
  const done = spawnSync(bin!, args, {
    cwd,
    encoding: "utf8",
    timeout: seconds * 1000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, CI: "1" },
  });
  const output = tail(`${done.stdout ?? ""}\n${done.stderr ?? ""}`) || "(no output)";
  if (done.error && (done.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
    return { ok: false, timedOut: true, output: `stopped after ${seconds}s\n${output}` };
  }
  return { ok: done.status === 0, timedOut: false, output };
};

export type Run =
  | { readonly _tag: "Passed" }
  | { readonly _tag: "Failed"; readonly check: Check; readonly output: string }
  | { readonly _tag: "Broken"; readonly why: string };

/**
 * Runs `use` in a throwaway worktree at `commit`, after the repo's install; removes the worktree after, and the build
 * folders Xcode made for it.
 */
export const withCopy = <A>(root: string, commit: string, config: Config, use: (copy: string) => A): A | { readonly _tag: "Broken"; readonly why: string } => {
  const at = mkdtempSync(join(tmpdir(), "cirak-check-"));
  const copy = join(at, "copy");
  try {
    const added = git(root, "worktree", "add", "--detach", "--quiet", copy, commit);
    if (added.status !== 0) return { _tag: "Broken", why: `could not make a worktree: ${tail(added.stderr)}` };
    if (config.install.length > 0) {
      const installed = run(copy, config.install, config.within);
      if (!installed.ok) return { _tag: "Broken", why: `install failed (${config.install.join(" ")}):\n${installed.output}` };
    }
    return use(copy);
  } finally {
    dropXcodeBuilds([copy]);
    git(root, "worktree", "remove", "--force", copy);
    rmSync(at, { recursive: true, force: true });
  }
};

/** Installs and runs `checks` at `commit` in a throwaway worktree, stopping at the first that fails. */
const runAt = (root: string, commit: string, checks: ReadonlyArray<Check>, config: Config): Run =>
  withCopy(root, commit, config, (copy): Run => {
    for (const check of checks) {
      const result = run(copy, check.run, config.within);
      if (result.timedOut) return { _tag: "Broken", why: `${check.name} ${result.output}` };
      if (!result.ok) return { _tag: "Failed", check, output: `${check.name} failed (${check.run.join(" ")}):\n${result.output}` };
    }
    return { _tag: "Passed" };
  });

/** Runs one check at `sha`, a commit in the project's git, with the repo's install first. */
export const runCheck = (root: string, sha: string, check: Check, config: Config): Run => runAt(root, sha, [check], config);

/** Fetches PR `pr`'s head from `origin` and runs the checks there. `sha` is the head the caller expects. */
export const checkPr = (root: string, pr: number, sha: string, config: Config): CheckResult => {
  let head: string;
  try {
    head = fetchPr(root, pr);
  } catch (e) {
    return { _tag: "Broken", why: `could not fetch PR #${pr}: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (head !== sha) return { _tag: "Broken", why: `PR #${pr} is at ${head}, not ${sha}` };
  return checkAt(root, sha, config);
};

/** Runs the checks at `sha`, a commit in the project's git; a failure is run again on the default branch's tip. */
export const checkAt = (root: string, sha: string, config: Config): CheckResult => {
  if (config.checks.length === 0) return { _tag: "Broken", why: "no checks are set in .cirak.toml ([[checks.run]])" };

  const atHead = runAt(root, sha, config.checks, config);
  switch (atHead._tag) {
    case "Passed":
      return { _tag: "Green", ran: config.checks.map((c) => c.name) };
    case "Broken":
      return atHead;
    case "Failed": {
      let main: string;
      try {
        main = fetchBase(root);
      } catch (e) {
        return { _tag: "Broken", why: `could not fetch the default branch: ${e instanceof Error ? e.message : String(e)}` };
      }
      const onMain = runAt(root, main, [atHead.check], config);
      return onMain._tag === "Failed"
        ? { _tag: "MainRed", name: atHead.check.name, output: onMain.output }
        : { _tag: "Red", name: atHead.check.name, output: atHead.output };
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
export const testsIn = (copy: string, config: Config): Tested => {
  if (config.tests.run === null) return { _tag: "Broken", why: "no test command is set ([tests] run in .cirak.toml)" };
  const out = join(copy, REPORT);
  rmSync(out, { force: true });
  const ran = run(copy, config.tests.run.map((word) => word.replaceAll("{out}", out)), config.within);
  if (ran.timedOut) return { _tag: "Broken", why: `the tests ${ran.output}` };
  try {
    return { _tag: "Ran", green: ran.ok, report: decodeReport(readFileSync(out, "utf8")), output: ran.output };
  } catch (e) {
    return { _tag: "Broken", why: `the tests wrote no vitest JSON report at {out} (${e instanceof Error ? e.message.split("\n")[0] : e}):\n${ran.output}` };
  }
};

/** Runs the repo's tests at `sha` in a throwaway copy, after the install. */
export const testsAt = (root: string, sha: string, config: Config): Tested => withCopy(root, sha, config, (copy) => testsIn(copy, config));
