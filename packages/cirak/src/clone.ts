/**
 * çırak's own copies of each repo, so a lane never depends on the folder a chat runs in or on the owner's uncommitted
 * work: one clone per repo at `~/.cirak/repos/<owner>/<name>`, and one worktree per agent step at
 * `~/.cirak/work/<owner>-<name>-<issue>-<step>-<n>`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { type Repo, repoText } from "./forge.ts";
import { home } from "./store.ts";

export class CloneError extends Error {
  readonly _tag = "CloneError";
}

const git = (cwd: string, ...args: ReadonlyArray<string>) => {
  const done = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (done.status !== 0) throw new CloneError(`git ${args[0]} failed: ${(done.stderr || done.stdout).trim().split("\n").at(-1)}`);
  return done.stdout.trim();
};

export const clonePath = (repo: Repo) => join(home(), "repos", repo.owner, repo.name);
const workRoot = () => join(home(), "work");

/** Clones the repo the first time, fetches it after. Answers the clone's path. */
export const ensureClone = (repo: Repo): string => {
  const at = clonePath(repo);
  if (!existsSync(join(at, ".git"))) {
    mkdirSync(join(home(), "repos", repo.owner), { recursive: true });
    const done = spawnSync("gh", ["repo", "clone", repoText(repo), at, "--", "--quiet"], { encoding: "utf8" });
    if (done.status !== 0) throw new CloneError(`could not clone ${repoText(repo)}: ${done.stderr.trim()}`);
  }
  git(at, "fetch", "--quiet", "--prune", "origin");
  git(at, "remote", "set-head", "origin", "--auto");
  return at;
};

/** The committed text of a file on the default branch, or null when it has none. */
export const committed = (clone: string, path: string): string | null => {
  const done = spawnSync("git", ["-C", clone, "show", `origin/HEAD:${path}`], { encoding: "utf8" });
  return done.status === 0 ? done.stdout : null;
};

export type Place = { readonly _tag: "Default" } | { readonly _tag: "Pr"; readonly pr: number };

/** A fresh worktree for one agent step, detached at the default branch's tip or at a PR's head. Answers its path. */
export const workspace = (repo: Repo, issue: number, step: string, place: Place): string => {
  const clone = ensureClone(repo);
  mkdirSync(workRoot(), { recursive: true });
  const stem = `${repo.owner}-${repo.name}-${issue}-${step.toLowerCase()}-`;
  const n = readdirSync(workRoot()).filter((name) => name.startsWith(stem)).length + 1;
  const at = join(workRoot(), `${stem}${n}`);
  if (place._tag === "Pr") git(clone, "fetch", "--quiet", "origin", `pull/${place.pr}/head`);
  git(clone, "worktree", "add", "--detach", "--quiet", at, place._tag === "Pr" ? "FETCH_HEAD" : "origin/HEAD");
  return at;
};

/** Removes every step worktree of one issue. Run when its lane is finished. */
export const sweep = (repo: Repo, issue: number): number => {
  if (!existsSync(workRoot())) return 0;
  const clone = clonePath(repo);
  const stem = `${repo.owner}-${repo.name}-${issue}-`;
  const gone = readdirSync(workRoot()).filter((name) => name.startsWith(stem));
  for (const name of gone) spawnSync("git", ["-C", clone, "worktree", "remove", "--force", join(workRoot(), name)]);
  spawnSync("git", ["-C", clone, "worktree", "prune"]);
  return gone.length;
};
