import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { templateOf } from "./git-template.ts";

// One ready git project is copied for each test (issue #149). A copy that still names the template, or shares a file
// with it, would let one test change what another one sees. Real git throughout. The temp folder is a link, so every
// path in it has two spellings on any machine, as it has on a Mac.

const savedTmp = process.env.TMPDIR;
let base = "";
/** The temp folder, spelled through a link. */
let linked = "";

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "cirak-template-test-"));
  mkdirSync(join(base, "home"));
  mkdirSync(join(base, "real"));
  linked = join(base, "link");
  symlinkSync(join(base, "real"), linked);
  process.env.TMPDIR = linked;
});

afterEach(() => {
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  rmSync(base, { recursive: true, force: true });
});

const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: join(base, "home"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();

const originOf = (dir: string) => join(dir, "origin.git");
const projectOf = (dir: string) => join(dir, "project");
const stepOf = (dir: string) => join(dir, "work", "step-1");
const postsIn = (at: string) => join(at, "src", "posts.ts");

/** Commits everything in `at`, with a new text for its source file, and answers the commit. */
const commit = (at: string, text: string): string => {
  mkdirSync(join(at, "src"), { recursive: true });
  writeFileSync(postsIn(at), text);
  git(at, "add", "-A");
  git(at, "commit", "-q", "-m", "posts");
  return git(at, "rev-parse", "HEAD");
};

/** Fills `dir` with a project, its origin with two branches, and a step folder. `address`: how the origin is spelled. */
const fill = (dir: string, address: string = originOf(dir)): void => {
  const root = projectOf(dir);
  git(dir, "init", "-q", "--bare", "-b", "main", originOf(dir));
  git(dir, "init", "-q", "-b", "main", root);
  commit(root, "export const post = () => 0;\n");
  git(root, "branch", "other");
  git(root, "remote", "add", "origin", address);
  git(root, "push", "-q", "origin", "main", "other");
  mkdirSync(join(dir, "work"));
  git(root, "worktree", "add", "--detach", "--quiet", stepOf(dir), "main");
  writeFileSync(join(root, "notes.txt"), "not in git\n");
};

/** The text of every file under `dir`, without git's own. */
const filesIn = (dir: string, under = ""): Record<string, string> => {
  const found: Record<string, string> = {};
  for (const entry of readdirSync(join(dir, under), { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "origin.git") continue;
    const path = join(under, entry.name);
    if (entry.isDirectory()) Object.assign(found, filesIn(dir, path));
    else found[path] = readFileSync(join(dir, path), "utf8");
  }
  return found;
};

/** The files, commits and branches of the project, its step folder and its origin. */
const stateOf = (dir: string) => ({
  files: filesIn(dir),
  project: {
    head: git(projectOf(dir), "rev-parse", "HEAD"),
    refs: git(projectOf(dir), "for-each-ref"),
    commits: git(projectOf(dir), "rev-list", "--all"),
    changed: git(projectOf(dir), "status", "--porcelain"),
  },
  step: { head: git(stepOf(dir), "rev-parse", "HEAD"), changed: git(stepOf(dir), "status", "--porcelain") },
  origin: { refs: git(originOf(dir), "for-each-ref"), commits: git(originOf(dir), "rev-list", "--all") },
  // The same origin, as the project itself reaches it.
  reached: git(projectOf(dir), "ls-remote", "--heads", "origin"),
});

/** The folders git lists for the repository that `at` belongs to, resolved. */
const worktreesFrom = (at: string): ReadonlyArray<string> =>
  git(at, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => realpathSync(line.slice("worktree ".length)))
    .toSorted();

describe("a git project copied from a template", { timeout: 120_000 }, () => {
  it("p1: a commit, a push and a changed file in one copy reach neither another copy nor a later one", () => {
    const start: Array<ReturnType<typeof stateOf>> = [];
    const template = templateOf((dir) => {
      fill(dir);
      start.push(stateOf(dir));
    });
    const changed = join(linked, "changed");
    const beside = join(linked, "beside");
    const later = join(linked, "later");
    template.copyTo(changed);
    // An empty folder is as good as a missing one.
    mkdirSync(beside);
    template.copyTo(beside);
    expect(stateOf(changed)).toEqual(start[0]);
    expect(stateOf(beside)).toEqual(start[0]);

    const sha = commit(projectOf(changed), "export const post = () => 1;\n");
    git(projectOf(changed), "push", "-q", "origin", "main", "main:refs/heads/added");
    // Written in place, so a file shared between copies would change in all of them.
    writeFileSync(postsIn(projectOf(changed)), "export const post = () => 2;\n");
    writeFileSync(join(projectOf(changed), "notes.txt"), "changed\n");
    writeFileSync(postsIn(stepOf(changed)), "export const post = () => 3;\n");
    template.copyTo(later);

    // The changes did land, in the copy's own origin.
    expect(git(originOf(changed), "rev-parse", "main")).toBe(sha);
    expect(git(originOf(changed), "rev-parse", "added")).toBe(sha);
    expect(stateOf(beside)).toEqual(start[0]);
    expect(stateOf(later)).toEqual(start[0]);
  });

  it("p2: git in a copy names only the copy's own origin and step folder, and works on without the template", () => {
    for (const spelled of ["linked", "resolved"] as const) {
      const built: Array<string> = [];
      const template = templateOf((dir) => {
        built.push(dir);
        fill(dir, originOf(spelled === "linked" ? dir : realpathSync(dir)));
      });
      const copy = join(linked, `copy-${spelled}`);
      template.copyTo(copy);
      const root = projectOf(copy);
      const step = stepOf(copy);

      const own = [realpathSync(root), realpathSync(step)].toSorted();
      for (const at of [root, step]) {
        expect(realpathSync(git(at, "remote", "get-url", "origin")), spelled).toBe(realpathSync(originOf(copy)));
        expect(realpathSync(git(at, "remote", "get-url", "--push", "origin")), spelled).toBe(realpathSync(originOf(copy)));
        expect(worktreesFrom(at), spelled).toEqual(own);
      }

      template.drop();
      expect(existsSync(built[0]!), spelled).toBe(false);

      expect(git(step, "status", "--porcelain"), spelled).toBe("");
      const sha = commit(step, "export const post = () => 1;\n");
      git(step, "push", "-q", "origin", "HEAD:refs/heads/from-step");
      expect(git(originOf(copy), "rev-parse", "from-step"), spelled).toBe(sha);
      git(root, "fetch", "-q", "origin");
      expect(git(root, "rev-parse", "refs/remotes/origin/from-step"), spelled).toBe(sha);
      expect(worktreesFrom(root), spelled).toEqual(own);
      git(root, "worktree", "remove", step);
      expect(existsSync(step), spelled).toBe(false);
      expect(worktreesFrom(root), spelled).toEqual([realpathSync(root)]);
    }
  });

  it("p3: several copies run the template's setup exactly once", () => {
    let runs = 0;
    const template = templateOf((dir) => {
      runs += 1;
      fill(dir);
      writeFileSync(join(dir, "run.txt"), String(runs));
    });
    const copies = ["one", "two", "three"].map((name) => join(linked, name));
    for (const copy of copies) template.copyTo(copy);

    expect(runs).toBe(1);
    for (const copy of copies) {
      expect(readFileSync(join(copy, "run.txt"), "utf8")).toBe("1");
      expect(existsSync(postsIn(projectOf(copy)))).toBe(true);
    }
  });
});
