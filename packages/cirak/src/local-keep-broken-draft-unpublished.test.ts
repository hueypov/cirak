import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { keepBrokenDraft } from "./local.ts";

const made: Array<string> = [];
afterEach(() => {
  made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const world = () => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-keep-"));
  made.push(dir);
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  writeFileSync(join(work, "who"), "main");
  sh(work, "add", "-A");
  sh(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "main");
  sh(work, "remote", "add", "origin", origin);
  sh(work, "push", "-q", "origin", "main");
  return { work, sha: sh(work, "rev-parse", "HEAD") };
};

describe("keepBrokenDraft", () => {
  it("keeps an unpublished lane's broken draft on this machine only", () => {
    const { work, sha } = world();
    keepBrokenDraft(work, { issue: 3, branch: "lane-3", published: false }, sha);
    expect(sh(work, "rev-parse", "refs/cirak/lane/3")).toBe(sha);
    expect(sh(work, "ls-remote", "origin", "refs/heads/lane-3")).toBe("");
  });

  it("pushes a published lane's broken draft to origin", () => {
    const { work, sha } = world();
    keepBrokenDraft(work, { issue: 3, branch: "lane-3", published: true }, sha);
    expect(sh(work, "ls-remote", "origin", "refs/heads/lane-3").split("\t")[0]).toBe(sha);
  });
});
