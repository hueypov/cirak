/**
 * çırak works in the project's own folder: no clone of its own. It reads origin through refs it keeps under
 * `refs/cirak/` (so it never moves your branches, `origin/*` or your files), and gives each agent step its own
 * worktree outside the project, at `~/.cirak/work/<owner>-<name>-<issue>-<step>-<n>`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Repo } from "./forge.ts";
import { home } from "./store.ts";

export class GitError extends Error {
  readonly _tag = "GitError";
}

const git = (cwd: string, ...args: ReadonlyArray<string>) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
const lastLine = (text: string) => text.trim().split("\n").at(-1) ?? "";

const must = (cwd: string, ...args: ReadonlyArray<string>): string => {
  const done = git(cwd, ...args);
  if (done.status !== 0) throw new GitError(`git ${args[0]} failed: ${lastLine(done.stderr || done.stdout)}`);
  return done.stdout.trim();
};

/** Fetches one remote ref into çırak's own ref and answers its sha. Lanes run side by side, so a lost ref lock is retried. */
const fetchInto = (root: string, from: string, into: string): string => {
  let done = git(root, "fetch", "--quiet", "--no-tags", "origin", `+${from}:${into}`);
  for (let tries = 1; done.status !== 0 && tries < 3; tries++)
    done = git(root, "fetch", "--quiet", "--no-tags", "origin", `+${from}:${into}`);
  if (done.status !== 0) throw new GitError(`could not fetch ${from}: ${lastLine(done.stderr)}`);
  return must(root, "rev-parse", into);
};

/** The default branch's tip on origin, kept at `refs/cirak/base`. */
export const fetchBase = (root: string): string => fetchInto(root, "HEAD", "refs/cirak/base");

/** PR `pr`'s head on origin, kept at `refs/cirak/pr/<pr>`: one ref per PR, so two lanes never read each other's. */
export const fetchPr = (root: string, pr: number): string => fetchInto(root, `refs/pull/${pr}/head`, `refs/cirak/pr/${pr}`);

/** A lane's branch on origin, kept at `refs/cirak/lane/<issue>`: where the next task of a split plan starts. */
export const fetchLane = (root: string, issue: number, branch: string): string =>
  fetchInto(root, `refs/heads/${branch}`, `refs/cirak/lane/${issue}`);

/** The committed text of a file on the default branch, or null when it has none. Fetches first. */
export const committed = (root: string, path: string): string | null => {
  fetchBase(root);
  const done = git(root, "show", `refs/cirak/base:${path}`);
  return done.status === 0 ? done.stdout : null;
};

/** Whether `path` is on the default branch as last fetched (`fetchBase`). Does not fetch: cheap enough to ask per path. */
export const onBase = (root: string, path: string): boolean => git(root, "cat-file", "-e", `refs/cirak/base:${path}`).status === 0;

/** Uncommitted changes in a copy, as `git status --short` lines; empty when clean. */
export const uncommitted = (at: string): ReadonlyArray<string> => must(at, "status", "--porcelain").split("\n").filter(Boolean);

/** The commit a copy is at. */
export const headOf = (at: string): string => must(at, "rev-parse", "HEAD");

/** How many commits `at`'s HEAD has that the default branch's tip does not. Fetches first. */
export const aheadOfBase = (at: string): number => Number(must(at, "rev-list", "--count", `${fetchBase(at)}..HEAD`));

/** Is `older` in `at`'s HEAD's history. */
export const contains = (at: string, older: string): boolean => git(at, "merge-base", "--is-ancestor", older, "HEAD").status === 0;

/** Pushes `at`'s HEAD to `branch` on origin. Never forced: a branch that moved elsewhere is refused. */
export const pushHead = (at: string, branch: string): void => {
  must(at, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
};

/** Is the default branch's tip on origin in PR `pr`'s head. Fetches both. */
export const prHasMain = (root: string, pr: number): boolean =>
  git(root, "merge-base", "--is-ancestor", fetchBase(root), fetchPr(root, pr)).status === 0;

/** Is code's last fetch of the default branch (`refs/cirak/base`) in `at`'s HEAD. Does not fetch. */
export const hasFetchedMain = (at: string): boolean => contains(at, "refs/cirak/base");

/** Where a PR stands against the default branch, after `catchUp`. */
export type CatchUp =
  /** The default branch is already in the PR. */
  | { readonly _tag: "Current"; readonly head: string }
  /** It was not; a clean merge of it was pushed to the PR's branch as `sha`. */
  | { readonly _tag: "Merged"; readonly sha: string }
  /** It was not, and merging it conflicts in `files`: nothing was pushed. */
  | { readonly _tag: "Conflicts"; readonly files: ReadonlyArray<string> };

/**
 * Takes the default branch into PR `pr` by a merge, never a rebase: the commits checks and review judged stay those
 * commits, and the branch only moves forward. Merges in a throwaway worktree, so nothing of the owner's moves.
 */
export const catchUp = (root: string, pr: number, branch: string): CatchUp => {
  const base = fetchBase(root);
  const head = fetchPr(root, pr);
  if (git(root, "merge-base", "--is-ancestor", base, head).status === 0) return { _tag: "Current", head };
  mkdirSync(workRoot(), { recursive: true });
  const at = join(workRoot(), `catchup-${pr}-${process.pid}-${Date.now()}`);
  must(root, "worktree", "add", "--detach", "--quiet", at, head);
  try {
    const merged = git(at, "merge", "--no-ff", "--no-edit", "-m", `Merge the default branch into #${pr}`, base);
    if (merged.status !== 0) {
      const files = must(at, "diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
      if (files.length === 0) throw new GitError(`git merge failed: ${lastLine(merged.stderr || merged.stdout)}`);
      return { _tag: "Conflicts", files };
    }
    pushHead(at, branch);
    return { _tag: "Merged", sha: headOf(at) };
  } finally {
    git(root, "worktree", "remove", "--force", at);
  }
};

export type Place =
  | { readonly _tag: "Default" }
  | { readonly _tag: "Pr"; readonly pr: number }
  /** The lane's own branch, before it has a PR: where a split plan's later tasks start. */
  | { readonly _tag: "Lane"; readonly branch: string };

const workRoot = () => join(home(), "work");
const stemOf = (repo: Repo, issue: number) => `${repo.owner}-${repo.name}-${issue}-`;

/** A fresh worktree for one agent step, detached at the default branch's tip, a PR's head, or the lane's branch. Answers its path. */
export const workspace = (root: string, repo: Repo, issue: number, step: string, place: Place): string => {
  mkdirSync(workRoot(), { recursive: true });
  const stem = `${stemOf(repo, issue)}${step.toLowerCase()}-`;
  const n = readdirSync(workRoot()).filter((name) => name.startsWith(stem)).length + 1;
  const at = join(workRoot(), `${stem}${n}`);
  const commit =
    place._tag === "Pr" ? fetchPr(root, place.pr) : place._tag === "Lane" ? fetchLane(root, issue, place.branch) : fetchBase(root);
  must(root, "worktree", "add", "--detach", "--quiet", at, commit);
  return at;
};

/** Removes every step worktree of one issue, and its PR's ref. Run when its lane is finished. */
export const sweep = (root: string, repo: Repo, issue: number, pr: number | null): number => {
  if (pr !== null) git(root, "update-ref", "-d", `refs/cirak/pr/${pr}`);
  git(root, "update-ref", "-d", `refs/cirak/lane/${issue}`);
  if (!existsSync(workRoot())) return 0;
  const gone = readdirSync(workRoot()).filter((name) => name.startsWith(stemOf(repo, issue)));
  for (const name of gone) git(root, "worktree", "remove", "--force", join(workRoot(), name));
  git(root, "worktree", "prune");
  return gone.length;
};
