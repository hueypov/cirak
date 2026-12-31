import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import { type Template, templateOf } from "./git-template.ts";
import type { Event } from "./lane.ts";
import { Lean } from "./lean.ts";
import { saveLane, workspace } from "./local.ts";
import { Store, testLayer } from "./store.ts";
import { stopLeftIn } from "./strays.ts";
import { claim, next, say, type Target } from "./work.ts";

// A lane that ends leaves no step folder behind, whichever way it ends (issue #86). Real git projects, origins, folders
// and store; GitHub and the model are stand-ins. The project with its step folders is built once and copied for each
// test.

// The real one, but where a test asks for `skipSearch`.
vi.mock("./strays.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./strays.ts")>();
  return { ...real, stopLeftIn: vi.fn(real.stopLeftIn) };
});

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 8;
const PR = 7;
const REF = `refs/cirak/lane/${ISSUE}`;
const MERGED = "c".repeat(40);
const STEPS = ["Triage", "Plan", "Build", "Fix", "Fix"] as const;
const ENDINGS = ["close", "triage", "merge"] as const;
type Ending = (typeof ENDINGS)[number];

const config: Config = { ...defaults, github: "none", checks: [{ name: "ok", run: ["true"] }] };

const made: Array<string> = [];
const locked: Array<string> = [];
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.CIRAK_HOME;
});
afterEach(() => {
  if (saved === undefined) delete process.env.CIRAK_HOME;
  else process.env.CIRAK_HOME = saved;
  // Back to the real one.
  vi.mocked(stopLeftIn).mockReset();
  for (const dir of locked.splice(0)) if (existsSync(dir)) chmodSync(dir, 0o755);
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const commit = (at: string, text: string): string => {
  mkdirSync(join(at, "src"), { recursive: true });
  writeFileSync(join(at, "src", "posts.ts"), text);
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", "posts");
  return sh(at, "rev-parse", "HEAD");
};

/** A project folder on main, with an origin that has main. */
const project = (dir: string, name: string): string => {
  const origin = join(dir, `${name}.git`);
  const root = join(dir, name);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  sh(root, "config", "user.email", "t@t");
  sh(root, "config", "user.name", "t");
  sh(root, "config", "commit.gpgsign", "false");
  commit(root, "export const post = () => 0;\n");
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  return root;
};

type World = {
  readonly dir: string;
  readonly root: string;
  readonly work: string;
  readonly target: Target;
  /** The issue's five step folders, in the order of `STEPS`. */
  readonly folders: ReadonlyArray<string>;
  /** The lane's last saved commit. */
  readonly sha: string;
};

/** The file in each template and copy that says what was made: the folders, as paths in it, and the lane's commit. */
const MADE = "made.json";
type Made = { readonly folders: ReadonlyArray<string>; readonly sha: string; readonly others: ReadonlyArray<string> };
const madeIn = (dir: string) => JSON.parse(readFileSync(join(dir, MADE), "utf8")) as Made;
const keepMade = (dir: string, all: Made): void => writeFileSync(join(dir, MADE), JSON.stringify(all));

/** A project and a çırak home, with five step folders for the issue and one commit saved on its lane. */
const readyLane = templateOf((dir) => {
  process.env.CIRAK_HOME = join(dir, "home");
  const root = project(dir, "r");
  const folders = STEPS.map((step) => workspace(root, repo, ISSUE, step, { _tag: "Default" }));
  const sha = commit(folders[2]!, "export const post = () => 1;\n");
  saveLane(root, { issue: ISSUE, branch: `cirak-${ISSUE}`, published: false }, sha);
  keepMade(dir, { folders: folders.map((at) => relative(dir, at)), sha, others: [] });
});

/** The same, with step folders of another issue and of a project whose name continues this one's. */
const laneAmongOthers = templateOf((dir) => {
  readyLane.copyTo(dir);
  process.env.CIRAK_HOME = join(dir, "home");
  const root = join(dir, "r");
  const longer = project(dir, "r-8");
  const others = [
    workspace(root, repo, 86, "Build", { _tag: "Default" }),
    workspace(root, repo, 86, "Fix", { _tag: "Default" }),
    workspace(longer, { owner: "o", name: "r-8" }, 5, "Build", { _tag: "Default" }),
  ];
  keepMade(dir, { ...madeIn(dir), others: others.map((at) => relative(dir, at)) });
});
afterAll(() => {
  readyLane.drop();
  laneAmongOthers.drop();
});

/** The test's own copy of the project, and the folders in it that are not the issue's. */
const world = (from: Template = readyLane): World & { readonly others: ReadonlyArray<string> } => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-ended-"));
  made.push(dir);
  from.copyTo(dir);
  process.env.CIRAK_HOME = join(dir, "home");
  const root = join(dir, "r");
  const { folders, sha, others } = madeIn(dir);
  const paths = (all: ReadonlyArray<string>) => all.map((at) => join(dir, at));
  return { dir, root, work: join(dir, "home", "work"), target: { repo, issue: ISSUE, root, config }, folders: paths(folders), sha, others: paths(others) };
};

/**
 * For the rest of the test, looks for no process left in a folder: the search lists every process on the machine, and
 * nothing runs in these folders. p1, p2 and p3 end a lane each way with the real search.
 */
const skipSearch = (): void => void vi.mocked(stopLeftIn).mockReturnValue(0);

/** The issue's step folders on disk now. */
const left = (w: World): ReadonlyArray<string> => readdirSync(w.work).filter((name) => /^o-r-8-[a-z]+-\d+$/.test(name));

/** The issue's step folders on git's list now. */
const listed = (w: World): ReadonlyArray<string> =>
  sh(w.root, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => basename(line))
    .filter((name) => /^o-r-8-[a-z]+-\d+$/.test(name));

/** The commit the lane's ref is at, or "" when there is no such ref. */
const refAt = (w: World): string => sh(w.root, "for-each-ref", "--format=%(objectname)", REF);

const toBuild: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once" },
  { _tag: "PlanApproved" },
];
const toShip = (sha: string): ReadonlyArray<Event> => [
  ...toBuild,
  { _tag: "Built", pr: PR },
  { _tag: "ChecksPassed", sha },
  { _tag: "ReviewPassed", sha, judged: [{ id: "c1", version: 1 }] },
];

/** Triage's answer: there is nothing to build. */
const NOTHING_TO_DO = {
  answer: "no",
  doneWhen: [],
  rule: "not_work",
  reason: "It asks for nothing.",
  duplicateOf: null,
  question: null,
  options: [],
};

type Needs = Store | Forge | Lean;

/** Runs `use` on a store that holds `events`. `loseTo`: the operator that takes the lane while GitHub takes the merge's comment. */
const run = <A>(
  w: World,
  events: ReadonlyArray<Event>,
  use: Effect.Effect<A, unknown, Needs>,
  loseTo: string | null = null,
): Promise<{ readonly answer: A; readonly lane: string }> => {
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
  const rules = rulesOf(config);
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      let merged = false;
      let taken = false;
      const no = () => Effect.die("not used in this test");
      const forge = Forge.of({
        canonical: no,
        defaultBranch: no,
        openPr: no,
        prFor: no,
        login: no,
        reviews: no,
        checkRuns: no,
        issue: () => Effect.succeed({ number: ISSUE, title: "Post once", body: "posts once", open: true, labels: [], url: `https://github.com/o/r/issues/${ISSUE}` }),
        issues: () => Effect.succeed([]),
        comment: () =>
          Effect.gen(function* () {
            if (merged && !taken && loseTo !== null) {
              taken = true;
              yield* claim(w.target, loseTo, true).pipe(Effect.provideService(Store, store), Effect.orDie);
            }
            return { url: `https://github.com/o/r/issues/${ISSUE}#issuecomment-1` };
          }),
        setLabel: () => Effect.void,
        closeIssue: () => Effect.void,
        pr: () => Effect.succeed({ head: w.sha, branch: `cirak-${ISSUE}`, state: "open", merged: null, url: `https://github.com/o/r/pull/${PR}` }),
        merge: () =>
          Effect.sync(() => {
            merged = true;
            return MERGED;
          }),
      } as unknown as Forge["Service"]);
      const lean = Lean.of({
        run: () => Effect.succeed({ session: "triage-session", form: NOTHING_TO_DO, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 }),
      } as unknown as Lean["Service"]);

      let kept = yield* store.read(repo, ISSUE, rules);
      for (const event of events) kept = yield* store.append(repo, ISSUE, kept, event, rules);
      const answer = yield* use.pipe(Effect.provideService(Forge, forge), Effect.provideService(Lean, lean));
      return { answer, lane: (yield* store.read(repo, ISSUE, rules)).lane._tag as string };
    }).pipe(Effect.provide(layer)) as Effect.Effect<{ readonly answer: A; readonly lane: string }, unknown>,
  );
};

/** Puts the lane's commit on origin as its PR's head, and answers the lane's events up to the merge. */
const opened = (w: World): ReadonlyArray<Event> => {
  sh(w.root, "push", "-q", "origin", `${w.sha}:refs/pull/${PR}/head`, `${w.sha}:refs/heads/cirak-${ISSUE}`);
  return toShip(w.sha);
};

/** Ends the lane one way, and checks it ended. */
const end = async (w: World, ending: Ending): Promise<void> => {
  if (ending === "close") {
    const { lane } = await run(w, toBuild, say(w.target, { close: "split", keepIssue: false }));
    expect(lane, ending).toBe("Closed");
  } else if (ending === "triage") {
    const { lane } = await run(w, [], next(w.target));
    expect(lane, ending).toBe("Closed");
  } else {
    const { lane } = await run(w, opened(w), next(w.target));
    expect(lane, ending).toBe("Done");
  }
};

describe("the step folders of a lane that ended", { timeout: 180_000 }, () => {
  it("p1: the owner's close removes all of the issue's step folders, with or without keeping the issue open", async () => {
    for (const keepIssue of [false, true]) {
      if (keepIssue) skipSearch();
      const w = world();
      expect(left(w)).toHaveLength(5);
      const { lane } = await run(w, toBuild, say(w.target, { close: "split", keepIssue }));
      expect(lane).toBe("Closed");
      expect(left(w), `keepIssue: ${keepIssue}`).toEqual([]);
      expect(listed(w), `keepIssue: ${keepIssue}`).toEqual([]);
    }
  });

  it("p2: a lane that triage closes keeps none of its step folders", async () => {
    const w = world();
    expect(left(w)).toHaveLength(5);
    await end(w, "triage");
    expect(left(w)).toEqual([]);
    expect(listed(w)).toEqual([]);
  });

  it("p3: a lane whose PR is merged keeps none of its step folders", async () => {
    const w = world();
    expect(left(w)).toHaveLength(5);
    await end(w, "merge");
    expect(left(w)).toEqual([]);
    expect(listed(w)).toEqual([]);
  });

  it("p4: the step folders are gone after a merge whose operator lost the lane before its next returned", async () => {
    skipSearch();
    const w = world();
    const { answer, lane } = await run(w, opened(w), Effect.exit(next(w.target, "first-operator")), "second-operator");
    expect(lane).toBe("Done");
    expect(answer._tag).toBe("Failure");
    expect(left(w)).toEqual([]);
  });

  it("p5: every ending leaves the folders of other issues and of a project whose name continues this one's", async () => {
    skipSearch();
    for (const ending of ENDINGS) {
      const w = world(laneAmongOthers);
      expect(w.others).toHaveLength(3);
      for (const at of w.others) writeFileSync(join(at, "draft.txt"), `not saved yet in ${basename(at)}`);

      await end(w, ending);

      for (const at of w.others) {
        const label = `${ending}: ${basename(at)}`;
        expect(existsSync(join(at, "draft.txt")), label).toBe(true);
        expect(readFileSync(join(at, "draft.txt"), "utf8"), label).toBe(`not saved yet in ${basename(at)}`);
        expect(readFileSync(join(at, "src", "posts.ts"), "utf8"), label).toBe("export const post = () => 0;\n");
        // Still a working copy of its project, not only files.
        expect(sh(at, "status", "--porcelain"), label).toBe("?? draft.txt");
      }
    }
  });

  it("p6: every ending also removes a step folder that git no longer lists", async () => {
    skipSearch();
    for (const ending of ENDINGS) {
      const w = world();
      const forgotten = w.folders[3]!;
      rmSync(join(w.root, ".git", "worktrees", basename(forgotten)), { recursive: true });
      expect(listed(w), ending).not.toContain(basename(forgotten));
      expect(existsSync(forgotten), ending).toBe(true);

      await end(w, ending);

      expect(existsSync(forgotten), ending).toBe(false);
      expect(left(w), ending).toEqual([]);
    }
  });

  it("p7: a step folder that cannot be deleted does not fail the close or keep the other step folders", async () => {
    skipSearch();
    const w = world();
    // The build folder: the first by name, so stopping at it would leave the rest.
    const stuck = w.folders[2]!;
    const dist = join(stuck, "dist");
    mkdirSync(dist);
    writeFileSync(join(dist, "out.js"), "built");
    chmodSync(dist, 0o555);
    locked.push(dist);
    // The fixture holds: this user cannot delete the file.
    expect(() => rmSync(join(dist, "out.js"))).toThrow();

    const { answer, lane } = await run(w, toBuild, say(w.target, { close: "split", keepIssue: false }));

    expect(answer._tag).toBe("Closed");
    expect(lane).toBe("Closed");
    expect(left(w).filter((name) => name !== basename(stuck))).toEqual([]);
  });

  it("p8: a closed lane's saved commit stays at its ref, also after next runs on it", async () => {
    skipSearch();
    const w = world();
    expect(refAt(w)).toBe(w.sha);
    const { answer, lane } = await run(
      w,
      toBuild,
      Effect.gen(function* () {
        yield* say(w.target, { close: "split", keepIssue: false });
        const closed = refAt(w);
        yield* next(w.target);
        return { closed, later: refAt(w) };
      }),
    );
    expect(lane).toBe("Closed");
    expect(answer).toEqual({ closed: w.sha, later: w.sha });
  });
});
