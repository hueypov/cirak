/**
 * çırak works in the project's own folder: no clone of its own. It reads origin through refs it keeps under
 * `refs/cirak/` (so it never moves your branches, `origin/*` or your files), and gives each agent step its own
 * worktree outside the project, at `~/.cirak/work/<owner>-<name>-<issue>-<step>-<n>`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Repo, repoText } from "./forge.ts";
import { handedOn, newerCopy, unguardGone } from "./guard.ts";
import { isDraft, numberedAs } from "./record.ts";
import { stopLeftIn } from "./strays.ts";
import { home as cirakHome, workRoot } from "./home.ts";
import { dropXcodeBuilds } from "./xcode.ts";

export class GitError extends Error {
  readonly _tag = "GitError";
}

/** Runs git in `cwd` and answers how it ended; never throws. */
export const git = (cwd: string, ...args: ReadonlyArray<string>) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
const lastLine = (text: string) => text.trim().split("\n").at(-1) ?? "";

/** What git printed, untouched: for `-z` output, where a path may start or end with a space. */
const raw = (cwd: string, ...args: ReadonlyArray<string>): string => {
  const done = git(cwd, ...args);
  if (done.status !== 0) throw new GitError(`git ${args.find((a) => !a.startsWith("--"))} failed: ${lastLine(done.stderr || done.stdout)}`);
  return done.stdout;
};

const must = (cwd: string, ...args: ReadonlyArray<string>): string => raw(cwd, ...args).trim();

/** Fetches one remote ref into çırak's own ref and answers its sha. Lanes run side by side, so a lost ref lock is retried. */
const fetchInto = (root: string, from: string, into: string): string => {
  let done = git(root, "fetch", "--quiet", "--no-tags", "origin", `+${from}:${into}`);
  for (let tries = 1; done.status !== 0 && tries < 3; tries++)
    done = git(root, "fetch", "--quiet", "--no-tags", "origin", `+${from}:${into}`);
  if (done.status !== 0) throw new GitError(`could not fetch ${from}: ${lastLine(done.stderr)}`);
  return must(root, "rev-parse", into);
};

/**
 * The branch a lane builds on, and the ref that keeps its tip as last fetched. `branch` null: the default branch, whose
 * ref every lane without a base of its own shares. A lane on another branch has its own ref, since lanes run side by side.
 * `left`: only for a lane whose first base merged into the default branch. `held` is the last commit of that base the lane
 * holds, and `joint` the ref that keeps what a fixer merges when the default branch conflicts (`catchUp`).
 */
export type Base = { readonly branch: string | null; readonly ref: string; readonly left?: { readonly held: string; readonly joint: string } };

export const MAIN: Base = { branch: null, ref: "refs/cirak/base" };

const onRef = (issue: number) => `refs/cirak/on/${issue}`;

/** What issue `issue`'s lane builds on, given the branch its events name (work.ts, `baseOf`). Not under `MAIN`'s ref: git allows no ref below another. */
export const baseFor = (issue: number, branch: string | null): Base => (branch === null ? MAIN : { branch, ref: onRef(issue) });

/** What a lane builds on once its first base merged into the default branch. It wrote that base's ref, so that one is free. */
export const baseAfter = (issue: number, held: string): Base => ({ ...MAIN, left: { held, joint: onRef(issue) } });

/** The ref an agent merges to take the base in by hand. */
export const mergeRefOf = ({ ref, left }: Base): string => left?.joint ?? ref;

/** How a text names `base`; `main`: its words for the default branch. */
export const baseName = ({ branch }: Base, main = "the default branch"): string => (branch === null ? main : `\`${branch}\``);

/** The base's tip on origin, kept at its ref. */
export const fetchBase = (root: string, base: Base = MAIN): string => fetchInto(root, base.branch === null ? "HEAD" : `refs/heads/${base.branch}`, base.ref);

/** PR `pr`'s head on origin, kept at `refs/cirak/pr/<pr>`: one ref per PR, so two lanes never read each other's. */
export const fetchPr = (root: string, pr: number): string => fetchInto(root, `refs/pull/${pr}/head`, `refs/cirak/pr/${pr}`);

/** A lane's branch on origin, kept at `refs/cirak/lane/<issue>`. */
export const fetchLane = (root: string, issue: number, branch: string): string =>
  fetchInto(root, `refs/heads/${branch}`, laneRef(issue));

/** Has origin a branch of this name now. */
export const onOrigin = (root: string, branch: string): boolean => must(root, "ls-remote", "origin", `refs/heads/${branch}`) !== "";

const rulesRef = (issue: number) => `refs/cirak/rules/${issue}`;

/** The tip of the issue's rule branch on origin, kept at `refs/cirak/rules/<issue>`; null when origin has no such branch. */
export const fetchRules = (root: string, issue: number, branch: string): string | null =>
  onOrigin(root, branch) ? fetchInto(root, `refs/heads/${branch}`, rulesRef(issue)) : null;

const workRef = (issue: number) => `refs/cirak/from/${issue}`;

/** The tip on origin of `branch`, whose work the issue's lane continues, kept at `refs/cirak/from/<issue>`. */
export const fetchWork = (root: string, issue: number, branch: string): string => fetchInto(root, `refs/heads/${branch}`, workRef(issue));

/**
 * Where origin's `branch` has a commit that `sha` does not hold, so someone else pushed there: the ref that keeps its
 * tip, just fetched. Null when `sha` holds all of it.
 */
export const pushedMeanwhile = (root: string, issue: number, branch: string, sha: string): string | null =>
  git(root, "merge-base", "--is-ancestor", fetchWork(root, issue, branch), sha).status === 0 ? null : workRef(issue);

/**
 * What a push of `sha` to origin's `branch` would publish: each commit that neither that branch nor the lane's base
 * has there now, oldest first. `diverged`: that branch has a commit `sha` does not hold, so the push would be refused.
 */
export const toPublish = (root: string, issue: number, branch: string, sha: string, base: Base): { readonly commits: ReadonlyArray<string>; readonly diverged: boolean } => {
  const there = onOrigin(root, branch) ? fetchWork(root, issue, branch) : null;
  const known = [fetchBase(root, base), ...(there === null ? [] : [there])];
  return {
    commits: must(root, "rev-list", "--reverse", "--topo-order", sha, "--not", ...known).split("\n").filter(Boolean),
    diverged: there !== null && git(root, "merge-base", "--is-ancestor", there, sha).status !== 0,
  };
};

/**
 * Where a lane's commits live. Until its PR is opened they are only on this machine, at `refs/cirak/lane/<issue>`:
 * checks and review run there, and nothing reaches GitHub but by `cirak share` (./share.ts). Once `published`, the branch on origin leads, since a person
 * may push to a PR; the ref follows it. The ref is the current lane's only: a closed lane's commits move to `closedRef`
 * when a new lane starts on its issue.
 */
export type LaneHome = { readonly issue: number; readonly branch: string; readonly published: boolean };

export const laneRef = (issue: number) => `refs/cirak/lane/${issue}`;

/** Where the commits of an issue's `k`-th closed lane stay, from 1. Not under `laneRef`: git allows no ref below another. */
const closedRef = (issue: number, k: number) => `refs/cirak/closed/${issue}/${k}`;

/** Is `folder` in a git project, also one that git cannot open. */
const hasGit = (folder: string): boolean =>
  existsSync(join(folder, ".git")) || (dirname(folder) !== folder && hasGit(dirname(folder)));

/**
 * The commit saved at the lane's ref; null when there is no such ref, or `root` is in no git project. Throws, naming the
 * ref, when it is there but gives no commit, or git cannot say.
 */
export const savedOf = (root: string, issue: number): string | null => {
  const ref = laneRef(issue);
  const read = git(root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
  if (read.status === 0) return read.stdout.trim();
  // That fails the same way for a missing and a broken ref. This lists a ref that is there, or warns about it by name.
  const listed = git(root, "for-each-ref", "--format=%(refname)", ref);
  if (listed.status !== 0) {
    if (!hasGit(resolve(root))) return null;
    throw new GitError(`could not look for the saved lane at ${ref}: ${lastLine(listed.stderr || listed.error?.message || "git stopped")}`);
  }
  // Git also warns about a broken ref whose name only starts the same, such as the lane of issue 80 for issue 8.
  if (new RegExp(`${ref}(?!\\d)`).test(`${read.stderr}\n${listed.stdout}\n${listed.stderr}`))
    throw new GitError(`the saved lane at ${ref} is there, but git cannot read a commit from it`);
  return null;
};

/**
 * Copies a closed lane's saved commits to their own ref, as the issue's `k`-th, and answers it with the commit; null
 * when none were saved. Copying again changes nothing. A lane ref that cannot be read is refused and left as it is. A
 * ref already at another commit is refused, never overwritten.
 */
export const keepClosed = (root: string, issue: number, k: number): { readonly ref: string; readonly sha: string } | null => {
  const sha = savedOf(root, issue);
  if (sha === null) return null;
  const ref = closedRef(issue, k);
  // The empty old value: only when the ref does not exist yet.
  if (git(root, "rev-parse", "--verify", "--quiet", ref).stdout.trim() !== sha) must(root, "update-ref", ref, sha, "");
  return { ref, sha };
};

/** Removes the lane's ref if it is still at `sha`, the commit `keepClosed` copied. */
export const dropLane = (root: string, issue: number, sha: string): void => {
  must(root, "update-ref", "-d", laneRef(issue), sha);
};

/** The lane's head now: fetched from origin once published, else the local ref. */
export const tipOf = (root: string, home: LaneHome): string =>
  home.published ? fetchLane(root, home.issue, home.branch) : must(root, "rev-parse", "--verify", `${laneRef(home.issue)}^{commit}`);

/** Is `sha` a commit in the project's own git: a copy made by `workspace` shares it, a separate clone does not. */
export const inProject = (root: string, sha: string): boolean => git(root, "cat-file", "-e", `${sha}^{commit}`).status === 0;

/**
 * Every push çırak makes: puts `sha` on origin's `branch`, never forced. It runs in the project's main folder, which git
 * lists first, whichever worktree `root` is: an agent's copy pushes to an address that fails (`guard`), and shares its
 * commits with the main folder. Answers how git ended; never throws.
 */
export const push = (root: string, branch: string, sha: string) => {
  const listed = git(root, "worktree", "list", "--porcelain", "-z");
  if (listed.status !== 0) return listed;
  const main = listed.stdout.split("\0")[0]!.slice("worktree ".length);
  return git(main, "push", "--quiet", "origin", `${sha}:refs/heads/${branch}`);
};

/**
 * Puts `sha` on origin's `branch`. Never forced: a branch that moved elsewhere is refused. A failure keeps all of git's
 * words, since the reason is rarely on the last line.
 */
export const pushTo = (root: string, branch: string, sha: string): void => {
  const done = push(root, branch, sha);
  if (done.status !== 0) throw new GitError(`git push failed: ${done.stderr?.trim() || done.stdout?.trim() || done.error?.message || "git stopped"}`);
};

/**
 * Moves the lane to `sha`, a commit in the project's git. Once published it pushes the branch first, never forced, so a
 * branch that moved elsewhere is refused and the ref stays where it was.
 */
export const saveLane = (root: string, home: LaneHome, sha: string): void => {
  if (home.published) pushTo(root, home.branch, sha);
  must(root, "update-ref", laneRef(home.issue), sha);
};

/**
 * Parks a broken writer draft on the local lane ref so redo (and prune-safe resume) can read it.
 * When published, also tries to push; a refused push still leaves the local ref and never throws — the writer's
 * own crash must still reach the reducer as TestsBroke.
 */
export const keepBrokenDraft = (root: string, home: LaneHome, sha: string): void => {
  must(root, "update-ref", laneRef(home.issue), sha);
  if (home.published) push(root, home.branch, sha);
};

/**
 * Keeps a commit on the lane's local ref, so git does not drop it: one that may not be pushed now, or the one a new lane
 * continues from. The next read of a published lane (`tipOf`) moves the ref back to origin's branch.
 */
export const keepHere = (root: string, issue: number, sha: string): void => {
  must(root, "update-ref", laneRef(issue), sha);
};

/** Puts the lane on origin, at `sha`, from where its PR is opened. Never forced. */
export const publishLane = (root: string, home: LaneHome, sha: string): void => saveLane(root, { ...home, published: true }, sha);

/** The committed text of a file on the base, or null when it has none. Fetches first. */
export const committed = (root: string, path: string, base: Base = MAIN): string | null => {
  fetchBase(root, base);
  const done = git(root, "show", `${base.ref}:${path}`);
  return done.status === 0 ? done.stdout : null;
};

/** The files `sha` changes against the base as last fetched (`fetchBase`). A moved file is both its paths. */
export const changedFiles = (root: string, sha: string, base: Base): ReadonlyArray<string> =>
  raw(root, "diff", "--name-only", "--no-renames", "-z", `${base.ref}...${sha}`).split("\0").filter(Boolean);

/** Every file that differs between commits `from` and `to`. A moved file is both its paths. */
export const changedBetween = (root: string, from: string, to: string): ReadonlyArray<string> =>
  raw(root, "diff", "--name-only", "--no-renames", "-z", from, to).split("\0").filter(Boolean);

/** Every file `at`'s HEAD changes since commit `from`. */
export const changedAll = (at: string, from: string): ReadonlyArray<string> =>
  must(at, "diff", "--name-only", from, "HEAD").split("\n").filter(Boolean);

/** Which of `paths` `at`'s HEAD changes since commit `from`. Each path is read as it is, never as a pattern or a folder. */
export const changedSince = (at: string, from: string, paths: ReadonlyArray<string>): ReadonlyArray<string> =>
  paths.length === 0
    ? []
    : raw(at, "--literal-pathspecs", "diff", "--name-only", "--no-renames", "-z", from, "HEAD", "--", ...paths)
        .split("\0")
        .filter((path) => paths.includes(path));

/** What `sha` changes against the base as last fetched, as a diff with no context lines. */
export const diffOf = (root: string, sha: string, base: Base): string => {
  const done = spawnSync("git", ["-C", root, "diff", "-U0", "--no-color", `${base.ref}...${sha}`], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (done.status !== 0) throw new GitError(`git diff failed: ${lastLine(done.stderr)}`);
  return done.stdout;
};

/** Every file at commit `sha`. */
export const filesAt = (root: string, sha: string): ReadonlyArray<string> => raw(root, "ls-tree", "-r", "-z", "--name-only", sha).split("\0").filter(Boolean);

/** A file's text at commit `sha`, or null when it has none there. */
export const textAt = (root: string, sha: string, path: string): string | null => {
  const done = git(root, "show", `${sha}:${path}`);
  return done.status === 0 ? done.stdout : null;
};

/**
 * Runs git on a scratch index that starts as `commit`'s tree, so no checkout, ref or folder is touched. `extra`: more
 * environment for git, such as a commit's dates.
 */
const onScratchIndex = <A>(
  root: string,
  commit: string,
  use: (run: (args: ReadonlyArray<string>, input?: string | Buffer) => string) => A,
  extra: Readonly<Record<string, string>> = {},
): A => {
  const at = mkdtempSync(join(tmpdir(), "cirak-index-"));
  const env = { ...process.env, ...extra, GIT_INDEX_FILE: join(at, "index") };
  const run = (args: ReadonlyArray<string>, input?: string | Buffer): string => {
    const done = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", env, ...(input === undefined ? {} : { input }) });
    if (done.status !== 0) throw new GitError(`git ${args[0]} failed: ${lastLine(done.stderr || done.stdout)}`);
    return done.stdout.trim();
  };
  try {
    run(["read-tree", commit]);
    return use(run);
  } finally {
    rmSync(at, { recursive: true, force: true });
  }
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
): string =>
  onScratchIndex(root, parent, (run) => {
    for (const f of files) run(["update-index", "--add", "--cacheinfo", `100644,${run(["hash-object", "-w", "--stdin"], f.text)},${f.path}`]);
    return run(["commit-tree", run(["write-tree"]), ...parents.flatMap((p) => ["-p", p]), "-m", message]);
  });

/**
 * One commit on top of `head` where each of `files` is as it was at `from` (content and mode; removed when it was not
 * there). Answers the new commit, or `head` when they already are. Moves no ref.
 */
export const putBack = (root: string, head: string, from: string, files: ReadonlyArray<string>, message: string): string => {
  if (files.length === 0) return head;
  // Each row is `<mode> <type> <id>\t<path>`, which `update-index --index-info` takes as it is. Mode 0 removes a path.
  const rows = raw(root, "--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", from, "--", ...files).split("\0");
  const entries = files.map((path) => rows.find((row) => row.slice(row.indexOf("\t") + 1) === path) ?? `0 ${"0".repeat(head.length)}\t${path}`);
  return onScratchIndex(root, head, (run) => {
    run(["update-index", "-z", "--index-info"], entries.map((entry) => `${entry}\0`).join(""));
    const tree = run(["write-tree"]);
    return tree === must(root, "rev-parse", `${head}^{tree}`) ? head : run(["commit-tree", tree, "-p", head, "-m", message]);
  });
};

/** What git printed, as bytes: for files that may not be UTF-8, and for long output. */
const bytes = (root: string, ...args: ReadonlyArray<string>): Buffer => {
  const done = spawnSync("git", ["-C", root, ...args], { maxBuffer: 256 * 1024 * 1024 });
  if (done.status !== 0) throw new GitError(`git ${args[0]} failed: ${lastLine(done.stderr?.toString("utf8") ?? "")}`);
  return done.stdout;
};

type Row = { readonly path: string; readonly mode: string; readonly id: string; readonly added: boolean };

/** Each file `sha` changes against the base as last fetched and still has: its mode and blob there. */
const changedRows = (root: string, sha: string, base: Base): ReadonlyArray<Row> => {
  // `-z --raw` prints `:<old mode> <mode> <old id> <id> <status>`, then the path, each ended by NUL.
  const parts = bytes(root, "diff", "--raw", "--no-abbrev", "--no-renames", "-z", `${base.ref}...${sha}`).toString("utf8").split("\0");
  const rows: Array<Row> = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [, mode, , id, status] = parts[i]!.split(" ");
    if (status !== "D") rows.push({ path: parts[i + 1]!, mode: mode!, id: id!, added: status === "A" });
  }
  return rows;
};

const GITLINK = "160000";

/**
 * Commits the rename of the one draft record (record.ts) that `sha` adds against the base as last fetched, on
 * top of `sha`: the file takes PR `pr`'s number, and its name follows in the text files the work changed. Every other
 * byte and mode stays. Answers the new commit, or `sha` when it adds no draft. The commit takes its author and dates
 * from `sha`, so the same input always gives the same commit, and a run after a stop knows it again. Moves no ref.
 * Throws when there are two drafts, or the numbered name is taken.
 */
export const nameRecord = (root: string, sha: string, pr: number, base: Base = MAIN): string => {
  const rows = changedRows(root, sha, base);
  const [draft, second] = rows.filter((row) => row.added && isDraft(row.path));
  if (draft === undefined) return sha;
  if (second !== undefined) throw new GitError(`the PR adds two draft decision records, ${draft.path} and ${second.path}, and its number can name only one`);
  const named = numberedAs(draft.path, pr);
  if (git(root, "cat-file", "-e", `${sha}:${named}`).status === 0) throw new GitError(`the decision record ${draft.path} cannot become ${named}: the work already has that file`);
  // One character per byte, so a file in any encoding comes back as it was.
  const nameIn = (path: string) => Buffer.from(basename(path)).toString("latin1");
  const [from, to] = [nameIn(draft.path), nameIn(named)];
  const [name = "", email = "", date = ""] = raw(root, "log", "-1", "--no-show-signature", "--date=raw", "--format=%cn%x00%ce%x00%cd", sha).trim().split("\0");
  const by = {
    GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: `@${date}`,
    GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: `@${date}`,
  };
  return onScratchIndex(
    root,
    sha,
    (run) => {
      const entries = rows.flatMap((row) => {
        const text = row.mode === GITLINK ? "" : bytes(root, "cat-file", "blob", row.id).toString("latin1");
        const mentions = text.includes(from) && !text.includes("\0");
        if (row !== draft && !mentions) return [];
        const id = mentions ? run(["hash-object", "-w", "--stdin"], Buffer.from(text.replaceAll(from, () => to), "latin1")) : row.id;
        return [`${row.mode} ${id}\t${row === draft ? named : row.path}\0`];
      });
      // Mode 0 removes a path.
      run(["update-index", "-z", "--index-info"], `0 ${"0".repeat(sha.length)}\t${draft.path}\0${entries.join("")}`);
      return run(["commit-tree", run(["write-tree"]), "-p", sha, "-m", `Give the decision record the number of PR ${pr}`]);
    },
    by,
  );
};

/** Whether `path` is on the base as last fetched (`fetchBase`). Does not fetch: cheap enough to ask per path. */
export const onBase = (root: string, path: string, base: Base): boolean => git(root, "cat-file", "-e", `${base.ref}:${path}`).status === 0;

/** Uncommitted changes in a copy, as `git status --short` lines; empty when clean. */
export const uncommitted = (at: string): ReadonlyArray<string> => must(at, "status", "--porcelain").split("\n").filter(Boolean);

/** The commit a copy is at. */
export const headOf = (at: string): string => must(at, "rev-parse", "HEAD");

/**
 * How many commits `at`'s HEAD has that the base's tip does not, and no base the lane left did. Fetches first. A base
 * branch that is gone from origin, merged and deleted while the builder worked, counts as last fetched.
 */
export const aheadOfBase = (at: string, base: Base = MAIN): number => {
  const tip = base.branch === null || onOrigin(at, base.branch) ? fetchBase(at, base) : baseTip(at, base);
  return Number(must(at, "rev-list", "--count", "HEAD", "--not", tip, ...(base.left ? [base.left.held] : [])));
};

/** Has `at`'s HEAD a commit, other than a merge, that neither `tip` nor the base as last fetched has. */
export const addsWork = (at: string, tip: string, base: Base): boolean =>
  Number(must(at, "rev-list", "--count", "--no-merges", "HEAD", "--not", tip, base.ref)) > 0;

/** Is `older` in `at`'s HEAD's history. */
export const contains = (at: string, older: string): boolean => git(at, "merge-base", "--is-ancestor", older, "HEAD").status === 0;

/** Is the base's tip on origin in PR `pr`'s head. Fetches both. */
export const prHasMain = (root: string, pr: number, base: Base = MAIN): boolean =>
  git(root, "merge-base", "--is-ancestor", fetchBase(root, base), fetchPr(root, pr)).status === 0;

/** The base's tip as last fetched (`fetchBase`). */
export const baseTip = (root: string, base: Base): string => must(root, "rev-parse", base.ref);

/**
 * The base commit `sha` was built and checked on: where it left the base as last fetched (their merge base). Tea's
 * `Main.tested`: when it is not the tip, the base moved on, and the head was never tested with what landed since.
 * After the lane left a base, it is that base's commit `sha` holds, until `sha` has more of the default branch than that
 * commit had.
 */
export const testedOn = (root: string, sha: string, base: Base = MAIN): string => {
  const met = must(root, "merge-base", base.ref, sha);
  if (base.left === undefined) return met;
  const stood = must(root, "merge-base", base.left.held, sha);
  return isIn(root, met, stood) ? stood : met;
};

/** Is commit `older` in the history of `newer`. Throws when git cannot say. */
const isIn = (root: string, older: string, newer: string): boolean => {
  const done = git(root, "merge-base", "--is-ancestor", older, newer);
  if (done.status !== 0 && done.status !== 1) throw new GitError(`git merge-base failed: ${lastLine(done.stderr)}`);
  return done.status === 0;
};

/**
 * Did the base move on to commit `to` after the base commit that `sha` holds: `to` is in the history of the base as last
 * fetched, and past that commit.
 */
export const movedPast = (root: string, sha: string, to: string, base: Base): boolean => {
  const met = must(root, "merge-base", base.ref, sha);
  return to !== met && isIn(root, met, to) && isIn(root, to, base.ref);
};

/** The parents of commit `sha`, in order. */
export const parentsOf = (root: string, sha: string): ReadonlyArray<string> =>
  must(root, "log", "-1", "--no-show-signature", "--format=%P", sha).split(" ").filter(Boolean);

/** All that commit `sha` says but who made it and when: its tree, parents and message. Two that match are the same change. */
export const contentOf = (root: string, sha: string): string => raw(root, "log", "-1", "--no-show-signature", "--format=%T%n%P%n%B", sha);

/**
 * The last commit of its base that issue `issue`'s lane holds, once the base's PR `pr` merged. Null when the lane holds
 * a commit of the base that was not in that PR, so the merge did not bring it along. Reads the base as the lane last
 * fetched it. A lane with no commits yet holds what it would start from.
 */
export const lastHeld = (root: string, issue: number, base: Base, pr: number): string | null => {
  const merged = fetchPr(root, pr);
  const tip = baseTip(root, base);
  const saved = savedOf(root, issue);
  if (saved === null) return must(root, "merge-base", tip, merged);
  const held = must(root, "merge-base", tip, saved);
  return isIn(root, held, merged) ? held : null;
};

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

/** Is code's last fetch of the base, or what it left for a fixer to merge, in `at`'s HEAD. Does not fetch. */
export const hasFetchedMain = (at: string, base: Base): boolean => contains(at, mergeRefOf(base));

/** Where a lane stands against its base, after `catchUp`. */
export type CatchUp =
  /** The base is already in the lane. */
  | { readonly _tag: "Current"; readonly head: string }
  /** It was not; a clean merge of it was saved to the lane (and pushed, once published) as `sha`. */
  | { readonly _tag: "Merged"; readonly sha: string }
  /** It was not, and merging it conflicts in `files`: nothing was pushed. */
  | { readonly _tag: "Conflicts"; readonly files: ReadonlyArray<string> };

/**
 * Takes the base into the lane by a merge, never a rebase: the commits checks and review judged stay those
 * commits, and the lane only moves forward. Merges in a throwaway worktree, so nothing of the owner's moves. The first
 * time after the lane left a base, `joinMain` does it.
 */
export const catchUp = (root: string, home: LaneHome, base: Base = MAIN): CatchUp => {
  const tip = fetchBase(root, base);
  const head = tipOf(root, home);
  if (git(root, "merge-base", "--is-ancestor", tip, head).status === 0) return { _tag: "Current", head };
  if (base.left !== undefined) {
    const from = testedOn(root, head, base);
    if (from !== must(root, "merge-base", tip, head)) return joinMain(root, home, { from, tip, head, joint: base.left.joint });
    must(root, "update-ref", base.left.joint, tip);
  }
  mkdirSync(workRoot(), { recursive: true });
  const at = join(workRoot(), `catchup-${home.issue}-${process.pid}-${Date.now()}`);
  must(root, "worktree", "add", "--detach", "--quiet", at, head);
  try {
    const merged = git(at, "merge", "--no-ff", "--no-edit", "-m", `Merge ${base.branch ?? "the default branch"} into ${home.branch}`, tip);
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

/**
 * Takes the default branch's `tip` into a lane whose base merged there as one new commit (a squash). The lane's `head`
 * holds the base's own commits, so a plain merge would see the base's changes on both sides, and conflict where the lane
 * edited them. This one starts from `from`, the base's commit the lane holds. When it conflicts all the same, `joint`
 * gets a commit with the tip's files and both `tip` and `from` as parents: `git merge` of it is this same merge.
 */
const joinMain = (
  root: string,
  home: LaneHome,
  { from, tip, head, joint }: { readonly from: string; readonly tip: string; readonly head: string; readonly joint: string },
): CatchUp => {
  const done = git(root, "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", `--merge-base=${from}`, head, tip);
  const [tree = "", ...files] = done.stdout.split("\0").filter(Boolean);
  if (done.status === 0) {
    const sha = must(root, "commit-tree", tree, "-p", head, "-p", tip, "-m", `Merge the default branch into ${home.branch}`);
    saveLane(root, home, sha);
    return { _tag: "Merged", sha };
  }
  if (done.status !== 1 || files.length === 0) throw new GitError(`git merge-tree failed: ${lastLine(done.stderr || done.stdout)}`);
  must(root, "update-ref", joint, must(root, "commit-tree", `${tip}^{tree}`, "-p", tip, "-p", from, "-m", "The default branch, with the merged base's own commits"));
  return { _tag: "Conflicts", files };
};

export type Place =
  /** The tip of the lane's base. Missing: the default branch's. */
  | { readonly _tag: "Default"; readonly base?: Base }
  /** The lane's head: where a split plan's later tasks, the fixers and the reviewers start. */
  | { readonly _tag: "Lane"; readonly home: LaneHome }
  /** One commit the project has: where the rule changes' PR is reviewed, and where existing work is triaged and planned. */
  | { readonly _tag: "At"; readonly sha: string };

const stemOf = (repo: Repo, issue: number) => `${repo.owner}-${repo.name}-${issue}-`;

/** Who asks for a copy: the agent session (`callerOf`, ./guard.ts), and how many events the lane had kept by then. */
export type Asker = { readonly caller: string; readonly turn: number };

/** The key, in the config git keeps for one copy, that holds who asked for it. It goes away with the copy. */
const ASKED_BY = "cirak.askedBy";

/** The key beside it that holds when the `cirak workspace` call that made the copy started. */
const STARTED_AT = "cirak.startedAt";

/**
 * The longest one call waits for the copies' lock, in milliseconds: it takes the lock at most once. Its fetches, with
 * their retries, end before that and add nothing to this figure; they have no time limit of their own.
 */
const LOCK_MS = 120_000;

/** SQLite's code for a lock that another connection holds. */
const SQLITE_BUSY = 5;

/**
 * Runs `use` while no other process makes a copy. The lock is a write transaction on a SQLite file that holds nothing,
 * so the system frees it when its process dies, however it dies. One lock serves every project on the machine, so no
 * fetch may run in `use`: one that hangs would fail the copies of every lane.
 */
const oneAtATime = <A>(use: () => A): A => {
  const db = new DatabaseSync(join(cirakHome(), "workspace-lock.db"), { timeout: LOCK_MS });
  try {
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (e) {
      if ((e as { readonly errcode?: number }).errcode !== SQLITE_BUSY) throw e;
      throw new GitError(`other cirak calls have been making copies for ${LOCK_MS / 1000} seconds: run this again once they are done`);
    }
    return use();
  } finally {
    db.close();
  }
};

/**
 * The worktree for one agent step, detached at the base's tip, the lane's head, or one commit. Answers its
 * path. One session keeps its copy: when `asker` already has one for this step, at the same turn of the lane, that one
 * is answered and nothing in it changes, also when a newer child has a newer copy. Any other asker, and a call that
 * names none, gets a fresh copy, which is then the step's newest.
 *
 * The call that started last owns the step. `startedAt` is when this one did, in milliseconds. When a copy of the step
 * was made by a call that started later, this one stalled and the step was handed on meanwhile: it throws, makes
 * nothing and stops nothing. A call with no `startedAt`, and a copy made by one, take no part in this.
 */
export const workspace = (root: string, repo: Repo, issue: number, step: string, place: Place, asker?: Asker, startedAt?: number): string => {
  mkdirSync(workRoot(), { recursive: true });
  const stem = `${stemOf(repo, issue)}${step.toLowerCase()}-`;
  // One value, written at once. It names the repo too: `a-b/c` and `a/b-c` have the same folder names.
  const askedBy = asker === undefined ? null : `${repoText(repo)} ${asker.caller} turn=${asker.turn}`;
  const ownCopy = () =>
    askedBy === null
      ? undefined
      : stepFolders(repo, issue).find(
          (copy) => basename(copy).startsWith(stem) && git(copy, "config", "--worktree", "--get", ASKED_BY).stdout.trim() === askedBy,
        );
  /** Was `copy` made by a call that started after this one? The value names the repo, as the other mark does. */
  const startedLater = (copy: string) => {
    const [of, at] = git(copy, "config", "--worktree", "--get", STARTED_AT).stdout.trim().split(" ");
    return startedAt !== undefined && of === repoText(repo) && Number(at) > startedAt;
  };
  // Safe without the lock: the mark is written last, so a copy that has it is finished.
  const had = ownCopy();
  if (had !== undefined) return had;
  const commit = place._tag === "Lane" ? tipOf(root, place.home) : place._tag === "At" ? place.sha : fetchBase(root, place.base);
  const { at, older } = oneAtATime(() => {
    // Again: a call at the same time, from the same session, may have made it since.
    const own = ownCopy();
    if (own !== undefined) return { at: own, older: [] };
    const later = stepFolders(repo, issue).find((copy) => basename(copy).startsWith(stem) && startedLater(copy));
    if (later !== undefined) throw new GitError(handedOn(newerCopy(later) ?? later));
    const n = readdirSync(workRoot()).filter((name) => name.startsWith(stem)).length + 1;
    const fresh = join(workRoot(), `${stem}${n}`);
    must(root, "worktree", "add", "--detach", "--quiet", fresh, commit);
    guard(root, fresh);
    if (startedAt !== undefined) must(fresh, "config", "--worktree", STARTED_AT, `${repoText(repo)} ${startedAt}`);
    // Last: a copy with this mark is finished.
    if (askedBy !== null) must(fresh, "config", "--worktree", ASKED_BY, askedBy);
    return { at: fresh, older: Array.from({ length: n - 1 }, (_, i) => join(workRoot(), `${stem}${i + 1}`)) };
  });
  // The step is the fresh copy's now: what still runs in its older copies is a child that was handed on.
  stopLeftIn(older);
  return at;
};

/** Where an agent's copy pushes: nowhere. The error names what to do instead. */
export const NO_PUSH = "/cirak-agents-never-push--code-saves-your-commits--run-cirak-built-fixed-or-tested";

/**
 * Agents never push: code saves their commits. Each agent copy gets its own push URL, one that fails, set in the
 * copy's own config (git's per-worktree config), so the project folder keeps its address. It refuses every push run in
 * the copy, code's too, which is why code pushes from the main folder (`push`). A guard, not a wall: an agent that
 * unsets it can still push, and review sees what reached the lane.
 */
const guard = (root: string, at: string): void => {
  must(root, "config", "extensions.worktreeConfig", "true");
  must(at, "config", "--worktree", "remote.origin.pushurl", NO_PUSH);
};

/**
 * The step folders of one issue on disk now, as paths. Only `<step>-<n>` may follow the issue's stem: issue 1 of `o/r`
 * must not match the folders of a project called `o/r-1`.
 */
export const stepFolders = (repo: Repo, issue: number): ReadonlyArray<string> => {
  if (!existsSync(workRoot())) return [];
  const stem = stemOf(repo, issue);
  return readdirSync(workRoot())
    .filter((name) => name.startsWith(stem) && /^[a-z]+-\d+$/.test(name.slice(stem.length)))
    .map((name) => join(workRoot(), name));
};

/**
 * Removes every step folder of one issue, the build folders Xcode made for them, and the refs kept for it. Run when its
 * lane has ended. `saved: "keep"` leaves the lane's own ref, which may be the only copy of work that was never pushed.
 * The refs of closed lanes before it (`closedRef`) always stay. As tea does (`leaveTree`): git's remove,
 * then the folder itself, since git refuses one it no longer lists. A folder that cannot go does not stop the others;
 * `stepFolders` still names it. Answers how many went.
 */
export const sweep = (root: string, repo: Repo, issue: number, pr: number | null, saved: "drop" | "keep" = "drop"): number => {
  if (pr !== null) git(root, "update-ref", "-d", `refs/cirak/pr/${pr}`);
  if (saved === "drop") git(root, "update-ref", "-d", laneRef(issue));
  git(root, "update-ref", "-d", rulesRef(issue));
  git(root, "update-ref", "-d", workRef(issue));
  git(root, "update-ref", "-d", onRef(issue));
  const folders = stepFolders(repo, issue);
  stopLeftIn(folders);
  dropXcodeBuilds(folders);
  for (const at of folders) {
    git(root, "worktree", "remove", "--force", at);
    try {
      rmSync(at, { recursive: true, force: true });
    } catch {
      // Still on disk, so `stepFolders` names it.
    }
  }
  git(root, "worktree", "prune");
  unguardGone();
  return folders.length - stepFolders(repo, issue).length;
};
