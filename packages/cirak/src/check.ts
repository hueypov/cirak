/**
 * Runs a repo's checks at one commit, in a fresh worktree of it, with no agent. The lane's Check step and
 * `cirak check` both come here.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config.ts";

export type CheckResult =
  | { readonly _tag: "Green"; readonly ran: ReadonlyArray<string> }
  | { readonly _tag: "Red"; readonly name: string; readonly output: string }
  /** The checks could not run at all: no commit, no install, a timeout. */
  | { readonly _tag: "Broken"; readonly why: string };

const TAIL = 80;
const tail = (text: string) => text.split("\n").slice(-TAIL).join("\n").trim();

const git = (root: string, ...args: ReadonlyArray<string>) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });

const run = (cwd: string, command: ReadonlyArray<string>, seconds: number) => {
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

/** Fetches PR `pr`'s head from `origin` and runs the checks there. `sha` is the head the caller expects. */
export const checkPr = (root: string, pr: number, sha: string, config: Config): CheckResult => {
  if (config.checks.length === 0) return { _tag: "Broken", why: "no checks are set in .cirak.toml ([[checks.run]])" };

  const fetched = git(root, "fetch", "--quiet", "origin", `pull/${pr}/head`);
  if (fetched.status !== 0) return { _tag: "Broken", why: `could not fetch PR #${pr}: ${tail(fetched.stderr)}` };
  const head = git(root, "rev-parse", "FETCH_HEAD").stdout.trim();
  if (head !== sha) return { _tag: "Broken", why: `PR #${pr} is at ${head}, not ${sha}` };

  const at = mkdtempSync(join(tmpdir(), "cirak-check-"));
  const copy = join(at, "copy");
  try {
    const added = git(root, "worktree", "add", "--detach", "--quiet", copy, sha);
    if (added.status !== 0) return { _tag: "Broken", why: `could not make a worktree: ${tail(added.stderr)}` };

    if (config.install.length > 0) {
      const installed = run(copy, config.install, config.within);
      if (!installed.ok) return { _tag: "Broken", why: `install failed (${config.install.join(" ")}):\n${installed.output}` };
    }
    for (const check of config.checks) {
      const result = run(copy, check.run, config.within);
      if (result.timedOut) return { _tag: "Broken", why: `${check.name} ${result.output}` };
      if (!result.ok) return { _tag: "Red", name: check.name, output: `${check.name} failed (${check.run.join(" ")}):\n${result.output}` };
    }
    return { _tag: "Green", ran: config.checks.map((c) => c.name) };
  } finally {
    git(root, "worktree", "remove", "--force", copy);
    rmSync(at, { recursive: true, force: true });
  }
};
