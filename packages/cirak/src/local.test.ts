import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  aheadOfBase,
  catchUp,
  commitFiles,
  committed,
  filesAt,
  textAt,
  contains,
  fetchBase,
  fetchRules,
  replays,
  testedOn,
  headOf,
  type LaneHome,
  prHasMain,
  publishLane,
  putBack,
  saveLane,
  sweep,
  tipOf,
  uncommitted,
  workspace,
} from "./local.ts";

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

/** An origin with main and lanes 1 and 2 (PRs #1 and #2), each writing its own `who`, and the owner's project folder on a branch of their own. */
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
  sh(work, "push", "-q", origin, "HEAD:refs/pull/1/head", "HEAD:refs/heads/lane-1");
  sh(work, "reset", "-q", "--hard", "HEAD~1");
  commit("pr2");
  sh(work, "push", "-q", origin, "HEAD:refs/pull/2/head", "HEAD:refs/heads/lane-2");
  const project = join(dir, "project");
  execFileSync("git", ["clone", "-q", origin, project]);
  sh(project, "switch", "-q", "-c", "mine");
  writeFileSync(join(project, "who"), "my own edit");
  return { project };
};

const repo = { owner: "o", name: "r" };
const published = (issue: number): LaneHome => ({ issue, branch: `lane-${issue}`, published: true });
const onLane = (issue: number) => ({ _tag: "Lane", home: published(issue) }) as const;

describe("workspace", () => {
  it("gives each lane's step its own copy at that lane's head, and leaves the owner's folder alone", () => {
    const { project } = world();
    const one = workspace(project, repo, 1, "Fix", onLane(1));
    const two = workspace(project, repo, 2, "Fix", onLane(2));
    const base = workspace(project, repo, 3, "Build", { _tag: "Default" });
    expect(readFileSync(join(one, "who"), "utf8")).toBe("pr1");
    expect(readFileSync(join(two, "who"), "utf8")).toBe("pr2");
    expect(readFileSync(join(base, "who"), "utf8")).toBe("main");
    expect(sh(project, "branch", "--show-current")).toBe("mine");
    expect(readFileSync(join(project, "who"), "utf8")).toBe("my own edit");
  });

  it("sweep removes one issue's copies and its lane ref, and no other", () => {
    const { project } = world();
    const one = workspace(project, repo, 1, "Fix", onLane(1));
    const two = workspace(project, repo, 2, "Fix", onLane(2));
    expect(sweep(project, repo, 1, 1)).toBe(1);
    expect(existsSync(one)).toBe(false);
    expect(existsSync(two)).toBe(true);
    expect(sh(project, "for-each-ref", "--format=%(refname)", "refs/cirak/lane")).toBe("refs/cirak/lane/2");
  });
});

describe("the rule branch on origin", () => {
  it("answers its tip, or null when origin has none, and sweep drops its ref", () => {
    const { project } = world();
    expect(fetchRules(project, 1, "lane-1")).toBe(sh(project, "rev-parse", "origin/lane-1"));
    expect(fetchRules(project, 2, "no-such-branch")).toBeNull();
    sweep(project, repo, 1, null);
    expect(sh(project, "for-each-ref", "refs/cirak/rules")).toBe("");
  });

  it("fails when origin cannot be read, rather than saying there is no branch", () => {
    const { project } = world();
    sh(project, "remote", "set-url", "origin", join(project, "gone.git"));
    expect(() => fetchRules(project, 1, "lane-1")).toThrow("ls-remote");
  });
});

describe("committed", () => {
  it("reads a file from origin's default branch, not the owner's working copy", () => {
    const { project } = world();
    expect(committed(project, "who")).toBe("main");
    expect(committed(project, "missing")).toBeNull();
  });
});

describe("saving a step's work", () => {
  it("keeps a lane on this machine until it is published, then on origin", () => {
    const { project } = world();
    const at = workspace(project, repo, 4, "Build", { _tag: "Default" });
    expect(aheadOfBase(at)).toBe(0);
    writeFileSync(join(at, "who"), "built");
    expect(uncommitted(at)).toEqual(["M who"]);
    sh(at, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "build");
    expect(uncommitted(at)).toEqual([]);
    expect(aheadOfBase(at)).toBe(1);
    const home: LaneHome = { issue: 4, branch: "huey/cirak-4", published: false };
    saveLane(project, home, headOf(at));
    expect(tipOf(project, home)).toBe(headOf(at));
    expect(sh(project, "ls-remote", "origin", "refs/heads/huey/cirak-4")).toBe("");
    publishLane(project, home, headOf(at));
    expect(sh(project, "ls-remote", "origin", "refs/heads/huey/cirak-4").split("\t")[0]).toBe(headOf(at));
    expect(tipOf(project, { ...home, published: true })).toBe(headOf(at));
  });

  it("refuses a push from an agent's copy, and leaves code's own pushes alone", () => {
    const { project } = world();
    const at = workspace(project, repo, 5, "Build", { _tag: "Default" });
    writeFileSync(join(at, "who"), "built");
    sh(at, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "build");
    expect(() => sh(at, "push", "-q", "origin", "HEAD:refs/heads/sneaky")).toThrow();
    expect(sh(project, "ls-remote", "origin", "refs/heads/sneaky")).toBe("");
    publishLane(project, { issue: 5, branch: "lane-5", published: false }, headOf(at));
    expect(sh(project, "ls-remote", "origin", "refs/heads/lane-5").split("\t")[0]).toBe(headOf(at));
  });

  /** An agent's copy of published lane 1, with one new commit. */
  const fixedCopy = (project: string) => {
    const at = workspace(project, repo, 1, "Fix", onLane(1));
    writeFileSync(join(at, "who"), "the fix");
    sh(at, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "fix");
    return at;
  };

  it("#137 p2: a published lane saved from an agent's copy goes to the project's own push address", () => {
    const { project } = world();
    const fetched = sh(project, "remote", "get-url", "origin");
    const pushed = join(project, "..", "pushed.git");
    execFileSync("git", ["clone", "-q", "--bare", fetched, pushed]);
    sh(project, "remote", "set-url", "--push", "origin", pushed);
    const at = fixedCopy(project);
    const before = sh(fetched, "rev-parse", "refs/heads/lane-1");
    saveLane(at, published(1), headOf(at));
    expect(sh(pushed, "rev-parse", "refs/heads/lane-1")).toBe(headOf(at));
    expect(sh(fetched, "rev-parse", "refs/heads/lane-1")).toBe(before);
    expect(sh(project, "rev-parse", "refs/cirak/lane/1")).toBe(headOf(at));
  });

  it("#137 p3: an agent's own push in its copy is refused, before and after code saves from there", () => {
    const { project } = world();
    const refs = () => sh(project, "ls-remote", "origin");
    const at = fixedCopy(project);
    const refused = () => {
      const before = refs();
      expect(() => sh(at, "push", "origin", "HEAD:refs/heads/lane-1")).toThrow();
      expect(() => sh(at, "push", "origin", "HEAD:refs/heads/sneaky")).toThrow();
      expect(refs()).toBe(before);
    };
    refused();
    saveLane(at, published(1), headOf(at));
    refused();
  });

  it("#137 p4: a failed save names the refused address and git's reason, and leaves the lane where it was", () => {
    const { project } = world();
    const gone = join(project, "..", "gone.git");
    sh(project, "remote", "set-url", "--push", "origin", gone);
    const at = fixedCopy(project);
    const before = sh(project, "rev-parse", "refs/cirak/lane/1");
    let message = "";
    try {
      saveLane(at, published(1), headOf(at));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/^git push failed: /);
    expect(message).toContain(gone);
    expect(message).toContain("does not appear to be a git repository");
    expect(sh(project, "rev-parse", "refs/cirak/lane/1")).toBe(before);
  });

  it("knows whether a copy has a lane's head", () => {
    const { project } = world();
    const one = workspace(project, repo, 1, "Fix", onLane(1));
    const pr1 = headOf(one);
    const two = workspace(project, repo, 2, "Fix", onLane(2));
    expect(contains(one, pr1)).toBe(true);
    expect(contains(two, pr1)).toBe(false);
  });
});

/** An origin whose main and PR #1 (branch `feat`) both start from one commit; the project folder is a clone. */
const forked = () => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-catchup-test-"));
  made.push(dir);
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  const commit = (file: string, text: string) => {
    writeFileSync(join(work, file), text);
    sh(work, "add", "-A");
    sh(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", `${file}: ${text}`);
  };
  commit("a", "base");
  sh(work, "push", "-q", origin, "main");
  sh(work, "switch", "-q", "-c", "feat");
  commit("a", "feat");
  const pushPr = () => {
    sh(work, "push", "-q", "-f", origin, "HEAD:refs/heads/feat");
    sh(work, "push", "-q", "-f", origin, "HEAD:refs/pull/1/head");
  };
  pushPr();
  const onMain = (file: string, text: string) => {
    sh(work, "switch", "-q", "main");
    commit(file, text);
    sh(work, "push", "-q", origin, "main");
    sh(work, "switch", "-q", "feat");
  };
  const project = join(dir, "project");
  execFileSync("git", ["clone", "-q", origin, project]);
  sh(project, "config", "user.email", "t@t");
  sh(project, "config", "user.name", "t");
  return { origin, project, onMain };
};

const feat: LaneHome = { issue: 1, branch: "feat", published: true };

describe("carrying a review across a moved main (tea's carry)", () => {
  it("carries it when the head only took main in, and not after a hand edit", () => {
    const { origin, project, onMain } = forked();
    const oldBase = fetchBase(project);
    const reviewed = sh(origin, "rev-parse", "refs/heads/feat");
    expect(testedOn(project, reviewed)).toBe(oldBase);
    onMain("b", "new on main");
    const caught = catchUp(project, feat);
    if (caught._tag !== "Merged") throw new Error(caught._tag);
    const newBase = sh(project, "rev-parse", "refs/cirak/base");
    expect(newBase).not.toBe(oldBase);
    expect(testedOn(project, caught.sha)).toBe(newBase);
    const given = { head: reviewed, base: oldBase };
    expect(replays(project, given, { head: caught.sha, base: newBase })).toBe(true);
    sh(project, "fetch", "-q", "origin", "refs/heads/feat:refs/test/feat");
    sh(project, "switch", "-q", "--detach", "refs/test/feat");
    writeFileSync(join(project, "a"), "edited by hand");
    sh(project, "commit", "-q", "-am", "hand edit");
    expect(replays(project, given, { head: sh(project, "rev-parse", "HEAD"), base: newBase })).toBe(false);
  });
});

describe("catchUp", () => {
  it("does nothing when the default branch is already in the PR", () => {
    const { project } = forked();
    expect(catchUp(project, feat)._tag).toBe("Current");
    expect(prHasMain(project, 1)).toBe(true);
  });

  it("merges a moved default branch cleanly and pushes it forward to the PR's branch", () => {
    const { origin, project, onMain } = forked();
    onMain("b", "new on main");
    expect(prHasMain(project, 1)).toBe(false);
    const caught = catchUp(project, feat);
    expect(caught._tag).toBe("Merged");
    const pushed = sh(origin, "rev-parse", "refs/heads/feat");
    expect(caught).toEqual({ _tag: "Merged", sha: pushed });
    expect(sh(origin, "show", `${pushed}:a`)).toBe("feat");
    expect(sh(origin, "show", `${pushed}:b`)).toBe("new on main");
    expect(sh(origin, "rev-list", "--parents", "-n", "1", pushed).split(" ")).toHaveLength(3);
  });

  it("merges into a lane not yet published on this machine only", () => {
    const { origin, project, onMain } = forked();
    const before = sh(origin, "rev-parse", "refs/heads/feat");
    const home: LaneHome = { issue: 9, branch: "feat", published: false };
    saveLane(project, home, sh(project, "rev-parse", "origin/feat"));
    onMain("b", "new on main");
    const caught = catchUp(project, home);
    expect(caught._tag).toBe("Merged");
    expect(tipOf(project, home)).toBe(caught._tag === "Merged" ? caught.sha : "");
    expect(sh(origin, "rev-parse", "refs/heads/feat")).toBe(before);
  });

  it("starts a later task's copy from the lane's branch, and sweep drops its ref", () => {
    const { project } = forked();
    const at = workspace(project, repo, 1, "Build", { _tag: "Lane", home: feat });
    expect(readFileSync(join(at, "a"), "utf8")).toBe("feat");
    sweep(project, repo, 1, null);
    expect(sh(project, "for-each-ref", "refs/cirak/lane")).toBe("");
  });

  it("names the conflicting files and pushes nothing", () => {
    const { origin, project, onMain } = forked();
    const before = sh(origin, "rev-parse", "refs/heads/feat");
    onMain("a", "main's own change");
    expect(catchUp(project, feat)).toEqual({ _tag: "Conflicts", files: ["a"] });
    expect(sh(origin, "rev-parse", "refs/heads/feat")).toBe(before);
    expect(sh(project, "worktree", "list").split("\n")).toHaveLength(1);
  });
});

describe("commitFiles", () => {
  it("commits whole files on a commit with no checkout, and moves nothing", () => {
    const { project } = world();
    const base = fetchBase(project);
    const head = sh(project, "rev-parse", "HEAD");
    const sha = commitFiles(project, base, [{ path: "src/a.test.ts", text: "it works\n" }, { path: "who", text: "tests\n" }], "Tests first");
    expect(sh(project, "rev-parse", `${sha}^`)).toBe(base);
    expect(textAt(project, sha, "src/a.test.ts")).toBe("it works\n");
    expect(textAt(project, sha, "who")).toBe("tests\n");
    expect(textAt(project, sha, "gone")).toBeNull();
    expect(filesAt(project, sha)).toEqual(["src/a.test.ts", "who"]);
    expect(sh(project, "rev-parse", "HEAD")).toBe(head);
    expect(uncommitted(project)).toEqual(["M who"]);
  });

  it("makes a merge commit: the first commit's tree with the files on it, and both as parents", () => {
    const { project } = world();
    const base = fetchBase(project);
    const pr2 = sh(project, "rev-parse", "origin/lane-2");
    const ours = commitFiles(project, base, [{ path: "rules.md", text: "v1\n" }], "rules");
    const merged = commitFiles(project, pr2, [{ path: "rules.md", text: "v1\n" }], "take main in", [ours, pr2]);
    expect(sh(project, "rev-list", "--parents", "-n", "1", merged).split(" ").slice(1)).toEqual([ours, pr2]);
    expect(textAt(project, merged, "who")).toBe("pr2");
    expect(textAt(project, merged, "rules.md")).toBe("v1\n");
  });

  it("puts files back as they were at an earlier commit, takes out one that was not there, and makes no second commit", () => {
    const { project } = world();
    // A name git would quote in its output.
    const from = commitFiles(project, fetchBase(project), [{ path: "src/é.test.ts", text: "the writer's" }], "Tests first");
    const work = commitFiles(project, from, ["src/é.test.ts", "new.test.ts", "code.ts"].map((path) => ({ path, text: "the builder's" })), "Build");
    const files = ["src/é.test.ts", "new.test.ts"];
    const sha = putBack(project, work, from, files, "Put back");
    expect(sh(project, "rev-parse", `${sha}^`)).toBe(work);
    expect(textAt(project, sha, "src/é.test.ts")).toBe("the writer's");
    expect(textAt(project, sha, "new.test.ts")).toBeNull();
    expect(textAt(project, sha, "code.ts")).toBe("the builder's");
    expect(putBack(project, sha, from, files, "Put back")).toBe(sha);
  });
});
