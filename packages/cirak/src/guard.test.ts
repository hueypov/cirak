import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guard, guardedCopy, newerCopy, patchedPaths, refusal, unguardGone } from "./guard.ts";

let root: string;
let copy: string;
const temp = ["/scratch"];
const why = (tool: string, input: Record<string, unknown>) => refusal(copy, copy, temp, tool, input);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "guard-"));
  copy = join(root, "work", "o-r-7-build-1");
  mkdirSync(copy, { recursive: true });
  process.env.CIRAK_HOME = root;
});
afterEach(() => {
  delete process.env.CIRAK_HOME;
  rmSync(root, { recursive: true, force: true });
});

describe("refusal", () => {
  it("lets reads and writes in the copy and the temp folders through", () => {
    expect(why("Read", { file_path: join(copy, "src/a.ts") })).toBeNull();
    expect(why("Read", { file_path: "src/a.ts" })).toBeNull();
    expect(why("Grep", { pattern: "x", path: copy })).toBeNull();
    expect(why("Glob", { pattern: "**/*.ts" })).toBeNull();
    expect(why("Write", { file_path: "/scratch/cirak-7-build.json" })).toBeNull();
    expect(why("Edit", { file_path: join(copy, "a.ts") })).toBeNull();
  });

  it("refuses reads and writes outside, and links that lead out", () => {
    expect(why("Read", { file_path: "/etc/passwd" })).toContain("outside your copy");
    expect(why("Grep", { pattern: "x", path: root })).toContain("outside your copy");
    expect(why("Glob", { pattern: "~/.ssh/*" })).toContain("leaves your copy");
    expect(why("Glob", { pattern: "**/../../x" })).toContain("leaves your copy");
    expect(why("Glob", { pattern: "/etc/*.conf" })).toContain("outside your copy");
    expect(why("Write", { file_path: join(root, "ledger.db") })).toContain("outside your copy");
    expect(why("NotebookEdit", { notebook_path: "/x/n.ipynb" })).toContain("outside your copy");
    symlinkSync(root, join(copy, "out"));
    expect(why("Read", { file_path: join(copy, "out/ledger.db") })).toContain("outside your copy");
  });

  it("refuses commands that talk to GitHub or the network", () => {
    for (const command of ["gh pr merge 3", "git push origin HEAD", "cd x && git fetch", "curl https://x", "pnpm publish"])
      expect(why("Bash", { command })).toContain("no network");
    expect(why("Bash", { command: "git commit -m 'x' && pnpm test" })).toBeNull();
    expect(why("Bash", { command: "cirak built --repo o/r --issue 7 --report-file /scratch/r.json" })).toBeNull();
  });

  it("refuses writes by shape outside the copy, another copy, and leaving the sandbox", () => {
    expect(why("Bash", { command: `echo x > ${join(root, "a")}` })).toContain("outside your copy");
    expect(why("Bash", { command: "rm -rf /usr/local/x" })).toContain("outside your copy");
    expect(why("Bash", { command: "echo x > /scratch/a 2>/dev/null" })).toBeNull();
    expect(why("Bash", { command: "git worktree add ../y" })).toContain("another working copy");
    expect(why("Bash", { command: "ls", dangerouslyDisableSandbox: true })).toContain("sandbox");
  });

  it("reads relative paths from where the agent is, not the copy", () => {
    expect(refusal(copy, root, temp, "Read", { file_path: "ledger.db" })).toContain("outside your copy");
    expect(refusal(copy, root, temp, "Read", { file_path: "work/o-r-7-build-1/a.ts" })).toBeNull();
  });

  it("checks each file of a Codex patch", () => {
    const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
    expect(patchedPaths(patch("*** Add File: a.txt", "+x", "*** Update File: b/c.ts", "*** Move to: d.ts"))).toEqual([
      "a.txt",
      "b/c.ts",
      "d.ts",
    ]);
    expect(why("apply_patch", { command: patch("*** Add File: src/a.ts", "+x", "*** Delete File: b.ts") })).toBeNull();
    expect(why("apply_patch", { command: patch("*** Add File: src/a.ts", "+x", `*** Update File: ${join(root, "x")}`) })).toContain(
      "outside your copy",
    );
    expect(why("apply_patch", { command: patch("*** Update File: a.ts", "*** Move to: ../../ledger.db") })).toContain("outside your copy");
  });

  it("leaves other tools alone", () => {
    expect(why("WebSearch", { query: "x" })).toBeNull();
  });
});

describe("marks", () => {
  it("guards a marked session in its copy, and forgets it once the copy is gone", () => {
    expect(guardedCopy("s-1")).toBeNull();
    guard("s-1", copy);
    expect(guardedCopy("s-1")).toBe(copy);
    expect(guardedCopy("../s-1")).toBeNull();
    unguardGone();
    expect(guardedCopy("s-1")).toBe(copy);
    rmSync(copy, { recursive: true });
    unguardGone();
    expect(guardedCopy("s-1")).toBeNull();
  });
});

describe("newerCopy", () => {
  it("names the newest copy of the same step, and nothing for the newest or another step", () => {
    const work = join(root, "work");
    for (const name of ["o-r-7-build-2", "o-r-7-build-10", "o-r-7-fix-3", "o-r-70-build-5", "o-r-7-build-x"]) mkdirSync(join(work, name));
    expect(newerCopy(copy)).toBe(join(work, "o-r-7-build-10"));
    expect(newerCopy(join(work, "o-r-7-build-10"))).toBeNull();
    expect(newerCopy(join(work, "o-r-7-fix-3"))).toBeNull();
    expect(newerCopy("/elsewhere/o-r-7-build-1")).toBeNull();
  });
});
