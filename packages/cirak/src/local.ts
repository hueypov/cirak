/**
 * çırak works in the project's own folder: no clone of its own. It reads origin through refs it keeps under
 * `refs/cirak/` (so it never moves your branches, `origin/*` or your files), and gives each agent step its own
 * worktree outside the project, at `~/.cirak/work/<owner>-<name>-<issue>-<step>-<n>`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Repo } from "./forge.ts";
import { unguardGone } from "./guard.ts";
import { stopLeftIn } from "./strays.ts";
import { workRoot } from "./home.ts";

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

/** The first entry is Git's main worktree. Only it uses the project's push settings for child delivery. */
export const projectRoot = (at: string): string => {
  const first = must(at, "worktree", "list", "--porcelain", "-z").split("\0")[0];
  if (!first?.startsWith("worktree ")) throw new GitError("git did not identify the project worktree");
  return first.slice("worktree ".length);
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

/** A lane's branch on origin, kept at `refs/cirak/lane/<issue>`. */
export const fetchLane = (root: string, issue: number, branch: string): string =>
  fetchInto(root, `refs/heads/${branch}`, laneRef(issue));

/**
 * Where a lane's commits live. Until its PR is opened they are only on this machine, at `refs/cirak/lane/<issue>`:
 * checks and review run there, and nothing reaches GitHub. Once `published`, the branch on origin leads, since a person
 * may push to a PR; the ref follows it.
 */
export type LaneHome = { readonly issue: number; readonly branch: string; readonly published: boolean };

export const laneRef = (issue: number) => `refs/cirak/lane/${issue}`;

/** The lane's head now: fetched from origin once published, else the local ref. */
export const tipOf = (root: string, home: LaneHome): string =>
  home.published ? fetchLane(root, home.issue, home.branch) : must(root, "rev-parse", "--verify", `${laneRef(home.issue)}^{commit}`);

/** Is `sha` a commit in the project's own git: a copy made by `workspace` shares it, a separate clone does not. */
export const inProject = (root: string, sha: string): boolean => git(root, "cat-file", "-e", `${sha}^{commit}`).status === 0;

class PushRejected extends GitError {}

/** Only fast-forward an existing PR branch. Pin the verified parent so a deletion cannot become a creation. */
export const saveLane = (root: string, home: LaneHome, sha: string): void => {
  if (home.published) {
    const ref = `refs/heads/${home.branch}`;
    const parent = tipOf(root, home);
    if (!contains(root, parent, sha)) throw new GitError(`cannot fast-forward ${ref} from ${parent} to ${sha}`);
    const pushed = git(root, "push", "--porcelain", `--force-with-lease=${ref}:${parent}`, "origin", `${sha}:${ref}`);
    if (pushed.status !== 0) {
      // Transport failures can leave the outcome unknown. Only a refusal is conclusive.
      const rejection = pushed.stdout?.split("\n").find(line => line.startsWith("!\t") && /\[(remote )?rejected\]/.test(line));
      if (rejection) throw new PushRejected(`git push failed: ${rejection}`);
      throw new GitError(`git push failed: ${pushed.error?.message ?? lastLine(pushed.stderr || pushed.stdout)}`);
    }
    // Recovery may have advanced the lane again while push was returning.
    return deliverLocal(root, home.issue, sha);
  }
  must(root, "update-ref", laneRef(home.issue), sha);
};

/**
 * Parks a broken writer draft on the local lane ref so redo (and prune-safe resume) can read it.
 * When published, also tries to push; a refused push still leaves the local ref and never throws — the writer's
 * own crash must still reach the reducer as TestsBroke.
 */
export const keepBrokenDraft = (root: string, home: LaneHome, sha: string): void => {
  must(root, "update-ref", laneRef(home.issue), sha);
  if (home.published) git(root, "push", "--quiet", "origin", `${sha}:refs/heads/${home.branch}`);
};

/** Protect the next ledger entry from pruning without changing the lane or its last delivered draft. */
export const pinDraft = (root: string, issue: number, sha: string): void => {
  must(root, "update-ref", `refs/cirak/pending/${issue}`, sha);
};

/** Keep a published draft reachable even when fetching the PR replaces the lane ref.
 * A clean merge preserves both the accepted files and a concurrent owner push. */
export const saveDraft = (root: string, home: LaneHome, sha: string, files: ReadonlyArray<string>, broken: boolean): string => {
  if (!home.published) {
    saveLane(root, home, sha);
    return sha;
  }
  must(root, "update-ref", `refs/cirak/draft/${home.issue}`, sha);
  try {
    const head = tipOf(root, home);
    if (contains(root, sha, head)) {
      // Ancestry alone does not prove the tests survived a later push. A broken draft is still readable from its own commit.
      const lost = broken || files.length === 0 ? "" : must(root, "diff", "--name-only", sha, head, "--", ...files);
      if (lost)
        throw new GitError(`${home.branch} at ${head} changed or removed accepted tests: ${lost.split("\n").join(", ")}. Restore them there from ${sha}, keep the newer work and retry.`);
      return sha;
    }
    let next = sha;
    if (!contains(root, head, sha)) {
      const merge = git(root, "merge-tree", "--write-tree", head, sha);
      if (merge.status !== 0 && merge.status !== 1)
        throw new GitError(`git merge-tree failed for ${head} and ${sha}: ${merge.error?.message ?? lastLine(merge.stderr)}`);
      if (merge.status === 1 || (files.length && must(root, "diff", "--name-only", sha, merge.stdout.trim(), "--", ...files)))
        throw new GitError(`Merge accepted draft ${sha} into ${home.branch} at ${head}, restore its test files and retry.`);
      next = must(root, "commit-tree", merge.stdout.trim(), "-p", head, "-p", sha, "-m", "Merge accepted tests into the updated PR branch");
    }
    saveLane(root, home, next);
    return sha;
  } catch (error) {
    // The writer can repair a broken draft from its local commit even if the PR rejects it.
    if (broken && error instanceof PushRejected) return `local:${sha}`;
    throw error;
  }
};

/** Puts `sha` on origin's `branch`. Never forced: a branch that moved elsewhere is refused. */
export const pushTo = (root: string, branch: string, sha: string): void => {
  must(root, "push", "--quiet", "origin", `${sha}:refs/heads/${branch}`);
};

/** Puts the lane on origin, at `sha`, from where its PR is opened. Never forced. */
export const publishLane = (root: string, home: LaneHome, sha: string): void => {
  pushTo(root, home.branch, sha);
  must(root, "update-ref", laneRef(home.issue), sha);
};

/** The committed text of a file on the default branch, or null when it has none. Fetches first. */
export const committed = (root: string, path: string): string | null => {
  fetchBase(root);
  const done = git(root, "show", `refs/cirak/base:${path}`);
  return done.status === 0 ? done.stdout : null;
};

/** The files `sha` changes against the default branch as last fetched (`fetchBase`). */
export const changedFiles = (root: string, sha: string): ReadonlyArray<string> =>
  must(root, "diff", "--name-only", `refs/cirak/base...${sha}`).split("\n").filter(Boolean);

/** Every file that differs between commits `from` and `to`. */
export const changedBetween = (root: string, from: string, to: string): ReadonlyArray<string> =>
  must(root, "diff", "--name-only", from, to).split("\n").filter(Boolean);

/** Every file `at`'s HEAD changes since commit `from`. */
export const changedAll = (at: string, from: string): ReadonlyArray<string> =>
  must(at, "diff", "--name-only", from, "HEAD").split("\n").filter(Boolean);

/** Which of `paths` `at`'s HEAD changes since commit `from`. */
export const changedSince = (at: string, from: string, paths: ReadonlyArray<string>): ReadonlyArray<string> =>
  paths.length === 0 ? [] : must(at, "diff", "--name-only", from, "HEAD", "--", ...paths).split("\n").filter(Boolean);

/** What `sha` changes against the default branch as last fetched, as a diff with no context lines. */
export const diffOf = (root: string, sha: string): string => {
  const done = spawnSync("git", ["-C", root, "diff", "-U0", "--no-color", `refs/cirak/base...${sha}`], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (done.status !== 0) throw new GitError(`git diff failed: ${lastLine(done.stderr)}`);
  return done.stdout;
};

/** Every file at commit `sha`. */
export const filesAt = (root: string, sha: string): ReadonlyArray<string> => must(root, "ls-tree", "-r", "--name-only", sha).split("\n").filter(Boolean);

/** A file's text at commit `sha`, or null when it has none there. */
export const textAt = (root: string, sha: string, path: string): string | null => {
  const done = git(root, "show", `${sha}:${path}`);
  return done.status === 0 ? done.stdout : null;
};

/**
 * Commits whole files on top of `parent`'s tree, in the project's git, with no checkout: a scratch index, then
 * `commit-tree`. `parents`: the new commit's parents, `[parent]` unless a merge names more. Moves no ref and touches no
 * folder. Answers the new commit.
 */
export const commitFiles = (
  root: string,
  parent: string,
  files: ReadonlyArray<{ readonly path: string; readonly text: string }>,
  message: string,
  parents: ReadonlyArray<string> = [parent],
): string => {
  const at = mkdtempSync(join(tmpdir(), "cirak-index-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(at, "index") };
  const run = (args: ReadonlyArray<string>, input?: string): string => {
    const done = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", env, ...(input === undefined ? {} : { input }) });
    if (done.status !== 0) throw new GitError(`git ${args[0]} failed: ${lastLine(done.stderr || done.stdout)}`);
    return done.stdout.trim();
  };
  try {
    run(["read-tree", parent]);
    for (const f of files) run(["update-index", "--add", "--cacheinfo", `100644,${run(["hash-object", "-w", "--stdin"], f.text)},${f.path}`]);
    return run(["commit-tree", run(["write-tree"]), ...parents.flatMap((p) => ["-p", p]), "-m", message]);
  } finally {
    rmSync(at, { recursive: true, force: true });
  }
};

/** Whether `path` is on the default branch as last fetched (`fetchBase`). Does not fetch: cheap enough to ask per path. */
export const onBase = (root: string, path: string): boolean => git(root, "cat-file", "-e", `refs/cirak/base:${path}`).status === 0;

/** Uncommitted changes in a copy, as `git status --short` lines; empty when clean. */
export const uncommitted = (at: string): ReadonlyArray<string> => must(at, "status", "--porcelain").split("\n").filter(Boolean);

/** The commit a copy is at. */
export const headOf = (at: string): string => must(at, "rev-parse", "HEAD");

/** How many commits `at`'s HEAD has that the default branch's tip does not. Fetches first. */
export const aheadOfBase = (at: string): number => Number(must(at, "rev-list", "--count", `${fetchBase(at)}..HEAD`));

/** Is `older` in the history of `head` in this repository? */
export const contains = (at: string, older: string, head = "HEAD"): boolean => {
  const result = git(at, "merge-base", "--is-ancestor", older, head);
  if (result.status === 0) return true;
  if (result.status === 1) {
    // Even shallow history can prove the opposite direction for distinct commits.
    if (must(at, "rev-parse", "--is-shallow-repository") === "true" &&
        git(at, "merge-base", "--is-ancestor", head, older).status !== 0)
      throw new GitError(`Cannot determine ancestry of ${older} and ${head} with shallow history. Fetch full history and retry.`);
    return false;
  }
  throw new GitError(`git merge-base failed for ${older} and ${head}: ${result.error?.message ?? lastLine(result.stderr || result.stdout || "unknown error")}`);
};

/** A cherry-picked fix also counts if merging the accepted work would add nothing to the tree. */
export const includesFix = (at: string, accepted: string, head: string): boolean => {
  if (contains(at, accepted, head)) return true;
  const merge = git(at, "merge-tree", "--write-tree", head, accepted);
  if (merge.status === 1) return false; // A conflicted merge needs reconciliation.
  if (merge.status !== 0)
    throw new GitError(`git merge-tree failed for ${head} and ${accepted}: ${merge.error?.message ?? lastLine(merge.stderr || merge.stdout || "unknown error")}`);
  return merge.stdout.trim() === must(at, "rev-parse", `${head}^{tree}`);
};

/** Delivery can race recovery after the intent was written. Compare and swap the
 * exact tip inspected here, including an absent ref on the first build. */
export const deliverLocal = (root: string, issue: number, sha: string): void => {
  const ref = laneRef(issue);
  const old = git(root, "show-ref", "--verify", "--quiet", ref).status === 1 ? "" : must(root, "rev-parse", "--verify", ref);
  if (old && contains(root, sha, old)) return;
  if (old && !contains(root, old, sha)) throw new GitError(`cannot fast-forward ${ref} from ${old} to ${sha}`);
  must(root, "update-ref", ref, sha, old);
};

/** An interrupted first build may have recorded its intent before creating the lane ref. */
export const savedLocally = (root: string, issue: number, sha: string): boolean => {
  const ref = laneRef(issue);
  if (git(root, "show-ref", "--verify", "--quiet", ref).status === 1) return false;
  return contains(root, sha, ref);
};

/** Is the default branch's tip on origin in PR `pr`'s head. Fetches both. */
export const prHasMain = (root: string, pr: number): boolean =>
  git(root, "merge-base", "--is-ancestor", fetchBase(root), fetchPr(root, pr)).status === 0;

/** The default branch's tip as last fetched (`fetchBase`). */
export const baseTip = (root: string): string => must(root, "rev-parse", "refs/cirak/base");

/**
 * The main `sha` was built and checked on: where it left the default branch as last fetched (their merge base). Tea's
 * `Main.tested`: when it is not the tip, main moved on, and the head was never tested with what landed since.
 */
export const testedOn = (root: string, sha: string): string => must(root, "merge-base", "refs/cirak/base", sha);

/**
 * Tea's carry, `replayed` (tea: stages/pipeline/carry.ts): the diff a review judged (`given`, from its base to its
 * head) replays cleanly onto `now.base` to exactly `now.head`'s tree. Then only main moved under it, and the review's
 * yes still stands. Anything else, a fix or a conflict resolved by hand, needs a new review.
 */
export const replays = (
  root: string,
  given: { readonly head: string; readonly base: string },
  now: { readonly head: string; readonly base: string },
): boolean => {
  const done = git(root, "merge-tree", "--write-tree", `--merge-base=${given.base}`, now.base, given.head);
  if (done.status !== 0) return false;
  return done.stdout.trim().split("\n")[0] === must(root, "rev-parse", `${now.head}^{tree}`);
};

/** Is code's last fetch of the default branch (`refs/cirak/base`) in `at`'s HEAD. Does not fetch. */
export const hasFetchedMain = (at: string): boolean => contains(at, "refs/cirak/base");

/** Where a lane stands against the default branch, after `catchUp`. */
export type CatchUp =
  | { readonly _tag: "FixDiverged"; readonly sha: string; readonly head: string }
  /** The default branch is already in the lane. */
  | { readonly _tag: "Current"; readonly head: string }
  /** It was not; a clean merge of it was saved to the lane (and pushed, once published) as `sha`. */
  | { readonly _tag: "Merged"; readonly sha: string }
  /** It was not, and merging it conflicts in `files`: nothing was pushed. */
  | { readonly _tag: "Conflicts"; readonly files: ReadonlyArray<string> };

/**
 * Takes the default branch into the lane by a merge, never a rebase: the commits checks and review judged stay those
 * commits, and the lane only moves forward. Merges in a throwaway worktree, so nothing of the owner's moves.
 */
export const catchUp = (root: string, home: LaneHome, accepted?: string): CatchUp => {
  const base = fetchBase(root);
  let head = tipOf(root, home);
  // A receipt proves a past push. After a resume or rewrite the live branch may still be its parent.
  if (accepted && !contains(root, accepted, head)) {
    if (!contains(root, head, accepted)) return { _tag: "FixDiverged", sha: accepted, head };
    saveLane(root, home, accepted);
    head = accepted;
  }
  if (contains(root, base, head)) return { _tag: "Current", head };
  mkdirSync(workRoot(), { recursive: true });
  const at = join(workRoot(), `catchup-${home.issue}-${process.pid}-${Date.now()}`);
  must(root, "worktree", "add", "--detach", "--quiet", at, head);
  try {
    const merged = git(at, "merge", "--no-ff", "--no-edit", "-m", `Merge the default branch into ${home.branch}`, base);
    if (merged.status !== 0) {
      const files = must(at, "diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
      if (files.length === 0) throw new GitError(`git merge failed: ${lastLine(merged.stderr || merged.stdout)}`);
      return { _tag: "Conflicts", files };
    }
    const sha = headOf(at);
    saveLane(root, home, sha);
    return { _tag: "Merged", sha };
  } finally {
    git(root, "worktree", "remove", "--force", at);
  }
};

export type Place =
  | { readonly _tag: "Default" }
  /** The lane's head: where a split plan's later tasks, the fixers and the reviewers start. */
  | { readonly _tag: "Lane"; readonly home: LaneHome; readonly reconcile?: string; readonly tests?: { readonly sha: string; readonly files: ReadonlyArray<string> } }
  /** One commit the project has: where the rule changes' PR is reviewed. */
  | { readonly _tag: "At"; readonly sha: string };

const stemOf = (repo: Repo, issue: number) => `${repo.owner}-${repo.name}-${issue}-`;

/** A fresh worktree for one agent step, detached at the default branch's tip, the lane's head, or one commit. Answers its path. */
export const workspace = (root: string, repo: Repo, issue: number, step: string, place: Place, revision?: number): string => {
  mkdirSync(workRoot(), { recursive: true });
  const stem = `${stemOf(repo, issue)}${step.toLowerCase()}-`;
  // Order child copies by assignment, even if an older command was paused after validation.
  const copies = readdirSync(workRoot()).filter((name) => name.startsWith(stem));
  const n = revision ?? copies.length + 1;
  const at = join(workRoot(), `${stem}${n}`);
  const commit = place._tag === "Lane" ? tipOf(root, place.home) : place._tag === "At" ? place.sha : fetchBase(root);
  let mergeTests: string | undefined;
  if (place._tag === "Lane" && place.tests?.files.length) {
    const { sha, files } = place.tests;
    // A rewritten PR can be a sibling of the tests. Bring them into the detached
    // copy first, leaving the accepted fix for the fixer to integrate.
    const present = contains(root, sha, commit);
    if (!present && place.reconcile && contains(root, sha, place.reconcile))
      mergeTests = sha;
    else if (!present || must(root, "diff", "--name-only", sha, commit, "--", ...files))
      throw new GitError(`The branch is missing accepted findings tests. Merge ${sha}, restore its test files and retry workspace.`);
  }
  must(root, "worktree", "add", "--detach", "--quiet", at, commit);
  if (mergeTests && place._tag === "Lane" && place.tests) {
    try {
      must(at, "merge", "--no-edit", mergeTests);
      if (changedSince(at, mergeTests, place.tests.files).length)
        throw new GitError(`Restore the accepted findings tests from ${mergeTests} before retrying workspace.`);
    } catch (error) {
      git(root, "worktree", "remove", "--force", at);
      throw error;
    }
  }
  guard(root, at);
  // The step is this copy's now: what still runs in its older copies is a child that was handed on.
  stopLeftIn(copies.filter((name) => Number(name.slice(stem.length)) < n).map((name) => join(workRoot(), name)));
  return at;
};

/** Where an agent's copy pushes: nowhere. The error names what to do instead. */
export const NO_PUSH = "/cirak-agents-never-push--code-saves-your-commits--run-cirak-built-fixed-or-tested";

/**
 * Agents never push: code saves their commits. Each agent copy gets its own push URL, one that fails, set in the
 * copy's own config (git's per-worktree config), so the project folder and code's own pushes are untouched. A guard,
 * not a wall: an agent that unsets it can still push, and review sees what reached the lane.
 */
const guard = (root: string, at: string): void => {
  must(root, "config", "extensions.worktreeConfig", "true");
  must(at, "config", "--worktree", "remote.origin.pushurl", NO_PUSH);
};

/** Removes every step worktree of one issue, and its PR's ref. Run when its lane is finished. */
export const sweep = (root: string, repo: Repo, issue: number, pr: number | null): number => {
  if (pr !== null) git(root, "update-ref", "-d", `refs/cirak/pr/${pr}`);
  git(root, "update-ref", "-d", `refs/cirak/lane/${issue}`);
  git(root, "update-ref", "-d", `refs/cirak/draft/${issue}`);
  git(root, "update-ref", "-d", `refs/cirak/pending/${issue}`);
  if (!existsSync(workRoot())) return 0;
  const gone = readdirSync(workRoot()).filter((name) => name.startsWith(stemOf(repo, issue)));
  stopLeftIn(gone.map((name) => join(workRoot(), name)));
  for (const name of gone) git(root, "worktree", "remove", "--force", join(workRoot(), name));
  git(root, "worktree", "prune");
  unguardGone();
  return gone.length;
};
