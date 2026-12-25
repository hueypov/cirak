import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { nameRecord } from "./local.ts";

// The commit that gives a draft record its PR's number (issue #132), on a real git repo.

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cirak-name-record-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const bytes = (...args: ReadonlyArray<string>): Buffer => execFileSync("git", ["-C", root, ...args], { stdio: ["ignore", "pipe", "ignore"] });
const sh = (...args: ReadonlyArray<string>): string => bytes(...args).toString("utf8").trim();

const write = (path: string, content: string | Buffer, mode?: number) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
  if (mode !== undefined) chmodSync(join(root, path), mode);
};
const commit = (): string => {
  sh("add", "-A");
  sh("commit", "-q", "-m", "a step");
  return sh("rev-parse", "HEAD");
};
/** Each path at `sha`, with its mode and blob. */
const treeOf = (sha: string): Readonly<Record<string, { readonly mode: string; readonly blob: string }>> =>
  Object.fromEntries(
    sh("ls-tree", "-r", "-z", sha)
      .split("\0")
      .filter(Boolean)
      .map((row) => {
        const [meta, path] = row.split("\t") as [string, string];
        const [mode, , blob] = meta.split(" ") as [string, string, string];
        return [path, { mode, blob }];
      }),
  );

const DRAFT = ".kalfa/decisions/0000-use-a-queue.md";
const NAMED = ".kalfa/decisions/0007-use-a-queue.md";

it("p6: the draft takes PR 7's number, its mentions in changed files follow, and all else stays as it was", () => {
  sh("init", "-q", "-b", "main");
  sh("config", "user.email", "t@t");
  sh("config", "user.name", "t");
  sh("config", "commit.gpgsign", "false");
  sh("config", "core.autocrlf", "false");
  write(".kalfa/decisions/0001-keep-one-process.md", "# Keep one process\n");
  write("docs/how.md", "Name a draft like 0000-use-a-queue.md.\n");
  write("src/queue.ts", "export const queue = [];\n");
  write("run.sh", "#!/bin/sh\n", 0o755);
  sh("update-ref", "refs/cirak/base", commit());

  write(DRAFT, "# Use a queue\n\nJobs clash, so they wait.  \n\n");
  // Odd ends on purpose: Windows line ends, letters outside ASCII, spaces and no last newline.
  write("src/queue.ts", `\n// Why: ${DRAFT}\r\n// kuyruk, sıra: see 0000-use-a-queue.md, and 0000-other.md\r\nexport const queue = [1];  `);
  write("run.sh", "#!/bin/sh\n# 0000-use-a-queue.md\necho run\n\n", 0o755);
  write("src/plain.ts", "\n\nexport const plain = 1;  ");
  write("src/latin.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  write("logo.bin", Buffer.concat([Buffer.from([0, 255, 254, 0]), Buffer.from("0000-use-a-queue.md"), Buffer.from([0, 200])]));
  symlinkSync("src/queue.ts", join(root, "latest"));
  const sha = commit();

  const named = nameRecord(root, sha, 7);

  expect(named).not.toBe(sha);
  expect(sh("rev-list", "--parents", "-n", "1", named).split(" ").slice(1)).toEqual([sha]);
  const before = treeOf(sha);
  const after = treeOf(named);
  const { [DRAFT]: draft, ...others } = before;
  expect(Object.keys(after).sort()).toEqual([...Object.keys(others), NAMED].sort());
  expect(after[NAMED]).toEqual(draft);

  const mentions = ["src/queue.ts", "run.sh"];
  for (const [path, was] of Object.entries(others)) {
    expect(after[path]?.mode, path).toBe(was.mode);
    if (!mentions.includes(path)) expect(after[path]?.blob, path).toBe(was.blob);
  }
  expect(bytes("show", `${named}:src/queue.ts`).toString("utf8")).toBe(
    `\n// Why: ${NAMED}\r\n// kuyruk, sıra: see 0007-use-a-queue.md, and 0000-other.md\r\nexport const queue = [1];  `,
  );
  expect(bytes("show", `${named}:run.sh`).toString("utf8")).toBe("#!/bin/sh\n# 0007-use-a-queue.md\necho run\n\n");
}, 60_000);
