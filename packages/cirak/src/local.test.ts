import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { aheadOfBase, committed, contains, headOf, pushHead, sweep, uncommitted, workspace } from "./local.ts";

const made: Array<string> = [];
const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.CIRAK_HOME;
  const home = mkdtempSync(join(tmpdir(), "cirak-home-"));
  made.push(home);
  process.env.CIRAK_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.CIRAK_HOME;
  else process.env.CIRAK_HOME = saved;
  made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

/** An origin with main and PRs #1 and #2, each writing its own `who`, and the owner's project folder on a branch of their own. */
const world = () => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-local-test-"));
  made.push(dir);
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  const commit = (who: string) => {
    writeFileSync(join(work, "who"), who);
    sh(work, "add", "-A");
    sh(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", who);
  };
  commit("main");
  sh(work, "push", "-q", origin, "main");
  commit("pr1");
  sh(work, "push", "-q", origin, "HEAD:refs/pull/1/head");
  sh(work, "reset", "-q", "--hard", "HEAD~1");
  commit("pr2");
  sh(work, "push", "-q", origin, "HEAD:refs/pull/2/head");
  const project = join(dir, "project");
  execFileSync("git", ["clone", "-q", origin, project]);
  sh(project, "switch", "-q", "-c", "mine");
  writeFileSync(join(project, "who"), "my own edit");
  return { project };
};

const repo = { owner: "o", name: "r" };

describe("workspace", () => {
  it("gives each PR's step its own copy at that PR's head, and leaves the owner's folder alone", () => {
    const { project } = world();
    const one = workspace(project, repo, 1, "Fix", { _tag: "Pr", pr: 1 });
    const two = workspace(project, repo, 2, "Fix", { _tag: "Pr", pr: 2 });
    const base = workspace(project, repo, 3, "Build", { _tag: "Default" });
    expect(readFileSync(join(one, "who"), "utf8")).toBe("pr1");
    expect(readFileSync(join(two, "who"), "utf8")).toBe("pr2");
    expect(readFileSync(join(base, "who"), "utf8")).toBe("main");
    expect(sh(project, "branch", "--show-current")).toBe("mine");
    expect(readFileSync(join(project, "who"), "utf8")).toBe("my own edit");
  });

  it("sweep removes one issue's copies and its PR ref, and no other", () => {
    const { project } = world();
    const one = workspace(project, repo, 1, "Fix", { _tag: "Pr", pr: 1 });
    const two = workspace(project, repo, 2, "Fix", { _tag: "Pr", pr: 2 });
    expect(sweep(project, repo, 1, 1)).toBe(1);
    expect(existsSync(one)).toBe(false);
    expect(existsSync(two)).toBe(true);
    expect(sh(project, "for-each-ref", "--format=%(refname)", "refs/cirak/pr")).toBe("refs/cirak/pr/2");
  });
});

describe("committed", () => {
  it("reads a file from origin's default branch, not the owner's working copy", () => {
    const { project } = world();
    expect(committed(project, "who")).toBe("main");
    expect(committed(project, "missing")).toBeNull();
  });
});

describe("pushing a step's work", () => {
  it("sees uncommitted work, counts commits on top of main, and pushes HEAD to a branch", () => {
    const { project } = world();
    const at = workspace(project, repo, 4, "Build", { _tag: "Default" });
    expect(aheadOfBase(at)).toBe(0);
    writeFileSync(join(at, "who"), "built");
    expect(uncommitted(at)).toEqual(["M who"]);
    sh(at, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "build");
    expect(uncommitted(at)).toEqual([]);
    expect(aheadOfBase(at)).toBe(1);
    pushHead(at, "huey/cirak-4");
    expect(sh(project, "ls-remote", "origin", "refs/heads/huey/cirak-4").split("\t")[0]).toBe(headOf(at));
  });

  it("knows whether a copy has a PR's head", () => {
    const { project } = world();
    const one = workspace(project, repo, 1, "Fix", { _tag: "Pr", pr: 1 });
    const pr1 = headOf(one);
    const two = workspace(project, repo, 2, "Fix", { _tag: "Pr", pr: 2 });
    expect(contains(one, pr1)).toBe(true);
    expect(contains(two, pr1)).toBe(false);
  });
});
