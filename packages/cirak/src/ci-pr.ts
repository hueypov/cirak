/**
 * `cirak ci hosted|local` without `--here`: makes the switch on GitHub's default branch, in a folder of its own, and
 * opens a PR with it. The owner's folder is only read. With `--here` the command calls `switchCi` alone.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Cause, Console, Effect, Layer, Schema } from "effect";
import { switchCi } from "./ci-settings.ts";
import { type GithubChecks, loadCommitted } from "./config.ts";
import { githubPath, readFacts } from "./facts.ts";
import * as ForgeLive from "./forge.ts";
import { Forge, type Repo, repoText } from "./forge.ts";
import { workRoot } from "./home.ts";
import { fetchBase, git, push, textAt } from "./local.ts";

/** Why no PR was opened, as one plain reason. */
class SwitchError extends Schema.TaggedError<SwitchError>()("SwitchError", { why: Schema.String }) {
  override get message() {
    return this.why;
  }
}

const said = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Runs one step; what it throws becomes "could not <what>: <why>". */
const step = <A>(what: string, run: () => A) =>
  Effect.try({ try: run, catch: (e) => new SwitchError({ why: `could not ${what}: ${said(e)}` }) });

/** What `git <what>` printed. A failure keeps all of git's words, since the remote's reason is rarely on the last line. */
const printed = (what: string | undefined, done: ReturnType<typeof git>): string => {
  if (done.status !== 0) throw new Error(done.stderr?.trim() || done.error?.message || `git ${what} stopped`);
  return done.stdout;
};

const must = (cwd: string, ...args: ReadonlyArray<string>): string => printed(args[0], git(cwd, ...args));

const useHere = (missing: string) =>
  new SwitchError({ why: `${missing}, so no PR can be opened: add --here to change the files in this folder instead` });

/** The GitHub repo a PR can be opened on, or a stop that names `--here`. Needs no GitHub login. */
const originOf = (root: string) =>
  Effect.gen(function* () {
    const { origin, hasCommits } = readFacts(root).git;
    const [owner, name] = ((origin && githubPath(origin)) ?? "").split("/");
    if (!owner || !name) return yield* Effect.fail(useHere("this folder has no GitHub remote"));
    if (!hasCommits) return yield* Effect.fail(useHere("this repo has no commits yet"));
    const head = yield* step(`read ${owner}/${name} on GitHub`, () => must(root, "ls-remote", "origin", "HEAD"));
    if (head.trim() === "") return yield* Effect.fail(useHere(`${owner}/${name} has no commits on GitHub yet`));
    return { owner, name } satisfies Repo;
  });

const SWITCHED = [".cirak.toml", ".github/workflows", ".cirak/workflows"];

/** Commits the switch made in `at` on top of `base`; null when it changed nothing. Runs no commit hook: `at` has no installed packages. */
const commitSwitch = (at: string, base: string, message: string): string | null => {
  const files = must(at, "ls-files", "-z", "--cached", "--others", "--", ...SWITCHED).split("\0").filter(Boolean);
  // Forced: many repos ignore `.cirak/`, and a parked workflow left out would be a deleted one.
  if (files.length > 0) must(at, "--literal-pathspecs", "add", "-A", "-f", "--", ...files);
  const tree = must(at, "write-tree").trim();
  return tree === must(at, "rev-parse", `${base}^{tree}`).trim() ? null : must(at, "commit-tree", tree, "-p", base, "-m", message).trim();
};

const titleOf = (github: GithubChecks | null) =>
  github === null ? "Run checks on GitHub (cirak ci hosted)" : `Run checks locally (cirak ci local --github ${github})`;

const bodyOf = (github: GithubChecks | null) =>
  [
    github === null ? "Removes `checks.github` from `.cirak.toml`." : `Sets \`checks.github = "${github}"\` in \`.cirak.toml\`.`,
    github === "none"
      ? "Moves the workflows marked `# cirak: managed` to `.cirak/workflows/`."
      : "Moves any parked workflow marked `# cirak: managed` back to `.github/workflows/`.",
    "The switch counts once this PR is merged.",
  ].join("\n");

/** A path under the work folder for one switch. Whatever is there is removed on every way out, an interrupt included. */
const inOwnFolder = <A, E, R>(root: string, id: string, use: (at: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => join(workRoot(), `ci-switch-${id}`)),
    use,
    (at) =>
      step(`remove ${at}`, () => {
        // Twice: a folder whose making was cut short is still locked.
        git(root, "worktree", "remove", "--force", "--force", at);
        rmSync(at, { recursive: true, force: true });
        git(root, "worktree", "prune");
      }).pipe(Effect.catch((e) => Console.error(e.message))),
  );

const openSwitch = (root: string, origin: Repo, github: GithubChecks | null) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const asked = <A>(call: Effect.Effect<A, ForgeLive.ForgeError>) =>
      call.pipe(Effect.mapError((e) => new SwitchError({ why: `could not read ${repoText(origin)} on GitHub: ${e.message}` })));
    const repo = yield* asked(forge.canonical(origin));
    const into = yield* asked(forge.defaultBranch(repo));
    const base = yield* step("fetch GitHub's default branch", () => fetchBase(root));
    const { prefix } = yield* step("read the committed settings", () =>
      loadCommitted(textAt(root, base, ".cirak.toml"), `${repoText(repo)}@${into}:.cirak.toml`),
    );
    const id = randomUUID().slice(0, 8);
    const branch = `${prefix}cirak-ci-${github ?? "hosted"}-${id}`;
    const title = titleOf(github);

    yield* inOwnFolder(root, id, (at) =>
      Effect.gen(function* () {
        yield* step("make a separate folder for the switch", () => {
          mkdirSync(workRoot(), { recursive: true });
          must(root, "worktree", "add", "--detach", "--quiet", at, base);
        });
        yield* step("switch where checks run", () => {
          try {
            switchCi(at, github);
          } catch (e) {
            // The folder is about to go, so its files are named by their place in the repo.
            throw new Error(said(e).replaceAll(`${at}/`, ""));
          }
        });
        const commit = yield* step("commit the switch", () => commitSwitch(at, base, title));
        if (commit === null) return yield* Console.log(`Nothing to change: ${into} on GitHub already has this setting.`);
        yield* step(`push ${branch}`, () => printed("push", push(root, branch, commit)));
        const pr = yield* forge.openPr(repo, { title, head: branch, base: into, body: bodyOf(github) }).pipe(
          Effect.mapError(
            (e) => new SwitchError({ why: `pushed ${branch}, but could not open its PR: ${e.message}. Open the PR by hand, or delete the branch` }),
          ),
        );
        yield* Console.log(`https://github.com/${repoText(repo)}/pull/${pr}`);
      }),
    );
  });

/** GitHub's layer, with a missing login told as a plain reason. */
const signedIn = Layer.catchCause(ForgeLive.layer, (cause) =>
  Layer.effect(Forge, Effect.fail(new SwitchError({ why: `could not sign in to GitHub: ${said(Cause.squash(cause))}` }))),
);

/** Opens a PR that sets `checks.github` (null removes it) on GitHub's default branch, and prints its link. */
export const switchCiByPr = (root: string, github: GithubChecks | null) =>
  originOf(root).pipe(Effect.flatMap((origin) => openSwitch(root, origin, github).pipe(Effect.provide(signedIn))));
