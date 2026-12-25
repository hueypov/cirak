import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean } from "./lean.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { branchOf, next, type Target } from "./work.ts";

// Reviewed work with a planned decision record, from its open PR to the merge (issue #132). Git is real: an origin, the
// project folder and the lane's branch. The checks, GitHub and the reviewer are stand-ins.

const seen = vi.hoisted(() => ({ ci: "green" as "green" | "pending", reviewed: [] as Array<string> }));

vi.mock("./check.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./check.ts")>()),
  checkAt: async () => ({ _tag: "Green" }),
}));
vi.mock("./local-checks.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./local-checks.ts")>()),
  checkHead: (_root: string, _repo: unknown, _pr: number, sha: string) =>
    Effect.succeed(
      seen.ci === "green"
        ? { asked: sha, at: sha, results: [{ name: "queue", state: "green" }] }
        : { asked: sha, at: null, results: [], why: "still running" },
    ),
}));
vi.mock("./review.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./review.ts")>()),
  // A review starts by packing its commit. Seeing that is enough here, so it ends there.
  packReview: (_root: string, given: { readonly head: string }) => {
    seen.reviewed.push(given.head);
    throw new Error("the reviewer is not part of this test");
  },
}));
vi.mock("./logs.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./logs.ts")>()),
  childSpends: () => [],
}));

const ENV = ["CIRAK_HOME", "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE"] as const;
const made: Array<string> = [];
let saved: ReadonlyArray<string | undefined> = [];
beforeEach(() => {
  saved = ENV.map((name) => process.env[name]);
  const home = mkdtempSync(join(tmpdir(), "cirak-home-"));
  made.push(home);
  process.env.CIRAK_HOME = home;
  Object.assign(seen, { ci: "green", reviewed: [] });
});
afterEach(() => {
  ENV.forEach((name, i) => {
    const was = saved[i];
    if (was === undefined) delete process.env[name];
    else process.env[name] = was;
  });
  made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const repo: Repo = { owner: "acme", name: "jobs" };
const ISSUE = 132;
const PR = 140;
const DRAFT = ".kalfa/decisions/0000-use-a-queue.md";
const NAMED = ".kalfa/decisions/0140-use-a-queue.md";
const OLD = ".kalfa/decisions/0003-keep-one-process.md";
const SETTINGS = ".kalfa/kalfa.toml";
const OLD_TEXT = "# Keep one process\n\nOne process is easy to run.\nTwo would need a lock.\n";
const RECORD = "# Use a queue\n\nJobs clash when they run side by side, so each one waits its turn.\n";

const config: Config = {
  ...defaults,
  github: "none",
  ship: { ...defaults.ship, ask: false },
  checks: [{ name: "queue", run: ["true"] }],
};

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** Path to its new text; null removes it. */
type Edits = Readonly<Record<string, string | null>>;
const commit = (at: string, edits: Edits): string => {
  for (const [path, text] of Object.entries(edits)) {
    if (text === null) {
      rmSync(join(at, path));
      continue;
    }
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), text);
  }
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", "a step");
  return sh(at, "rev-parse", "HEAD");
};

type World = {
  readonly root: string;
  readonly origin: string;
  readonly target: Target;
  readonly branch: string;
  /** Main before the work. */
  readonly main: string;
  /** The work's head, as the review passed it. */
  readonly work: string;
  readonly merges: Array<{ readonly pr: number; readonly sha: string }>;
};

/** The planned work: the code, a comment that names the draft, and the draft itself. */
const WORK: Edits = { "src/queue.ts": `// Why a queue: ${DRAFT}\nexport const queue = [1];\n`, [DRAFT]: RECORD };

/** Main with three records, and the work with `more` on its open PR. */
const world = (more: Edits = {}): World => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-new-record-"));
  made.push(dir);
  const origin = join(dir, "origin.git");
  const root = join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  sh(root, "config", "user.email", "t@t");
  sh(root, "config", "user.name", "t");
  sh(root, "config", "commit.gpgsign", "false");
  const main = commit(root, {
    ".kalfa/decisions/0001-use-typescript.md": "# Use TypeScript\n\nTypes catch slips.\n",
    ".kalfa/decisions/0002-use-sqlite.md": "# Use SQLite\n\nOne file holds it all.\n",
    [OLD]: OLD_TEXT,
    [SETTINGS]: 'name = "jobs"\nstrict = true\n',
    "src/queue.ts": "export const queue = [];\n",
  });
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  sh(root, "update-ref", "refs/cirak/base", main);

  const target: Target = { repo, issue: ISSUE, root, config };
  const branch = branchOf(target);
  const copy = join(dir, "copy");
  sh(root, "worktree", "add", "--detach", "--quiet", copy, main);
  const work = commit(copy, { ...WORK, ...more });
  sh(root, "push", "-q", "origin", `${work}:refs/heads/${branch}`);
  sh(root, "update-ref", `refs/cirak/lane/${ISSUE}`, work);
  // As GitHub does, the PR's own ref follows its branch.
  sh(origin, "symbolic-ref", `refs/pull/${PR}/head`, `refs/heads/${branch}`);
  return { root, origin, target, branch, main, work, merges: [] };
};

const mainOf = (w: World) => sh(w.origin, "rev-parse", "refs/heads/main");
const headOnPr = (w: World) => sh(w.origin, "rev-parse", `refs/heads/${w.branch}`);
const filesOn = (w: World, ref: string) => sh(w.origin, "ls-tree", "-r", "--name-only", ref).split("\n");

const run = <X>(w: World, effect: Effect.Effect<X, unknown, Store | Forge | Lean>): Promise<X> => {
  const no = () => Effect.die("not used in this test");
  const forge = {
    canonical: no, issues: no, login: no, reviews: no, checkRuns: no, openPr: no,
    defaultBranch: () => Effect.succeed("main"),
    prFor: () => Effect.succeed(PR),
    issue: () => Effect.succeed({ title: "Queue", body: "Jobs wait", url: "https://github.com/acme/jobs/issues/132", open: true }),
    pr: () =>
      Effect.sync(() => {
        const landed = w.merges.at(-1);
        return {
          head: headOnPr(w),
          branch: w.branch,
          state: landed ? "merged" : "open",
          merged: landed ? landed.sha : null,
          url: "https://github.com/acme/jobs/pull/140",
        };
      }),
    comment: () => Effect.succeed({ url: "https://github.com/acme/jobs/issues/132#issuecomment-1" }),
    setLabel: () => Effect.void,
    closeIssue: () => Effect.void,
    merge: (_repo: Repo, ready: { readonly pr: number; readonly sha: string }) =>
      Effect.sync(() => {
        w.merges.push({ pr: ready.pr, sha: ready.sha });
        sh(w.origin, "update-ref", "refs/heads/main", ready.sha);
        return ready.sha;
      }),
  } as unknown as Forge["Service"];
  return Effect.runPromise(
    effect.pipe(
      Effect.provideService(Forge, forge),
      Effect.provideService(Lean, { run: () => Effect.die("no agent runs in this test") } as unknown as Lean["Service"]),
      Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
    ) as Effect.Effect<X, unknown, never>,
  );
};

const readNow = Effect.gen(function* () {
  return yield* (yield* Store).read(repo, ISSUE, rulesOf(config));
});

/** Brings the lane to the merge step: planned with its record, built, checked, reviewed, and its PR open. */
const toMerge = (w: World) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const events: ReadonlyArray<Event> = [
      { _tag: "Triaged", doneWhen: ["jobs wait in a queue"] },
      { _tag: "Planned", plan: "Put each job in a queue", record: DRAFT },
      { _tag: "PlanApproved" },
      { _tag: "Built" },
      { _tag: "ChecksPassed", sha: w.work },
      { _tag: "ReviewPassed", sha: w.work, base: w.main, judged: [{ id: "c1", version: 1 }] },
      { _tag: "Published", pr: PR },
    ];
    let kept: Kept = yield* readNow;
    for (const event of events) kept = yield* store.append(repo, ISSUE, kept, event, rulesOf(config));
    expect(kept.lane._tag).toBe("Ship");
  });

/** Runs the merge step once from there, and answers the lane as kept. */
const ship = (w: World) =>
  run(
    w,
    Effect.gen(function* () {
      yield* toMerge(w);
      yield* next(w.target);
      return yield* readNow;
    }),
  );

/** The work landed once, under the PR's number, and nobody was asked or paid again. */
const expectLanded = (w: World, kept: Kept) => {
  expect(kept.lane._tag).toBe("Done");
  expect(w.merges.map((m) => m.pr)).toEqual([PR]);
  const files = filesOn(w, "refs/heads/main");
  expect(files).toContain(NAMED);
  expect(files.filter((path) => path.includes("0000-"))).toEqual([]);
  const tags = kept.events.map((e) => e._tag);
  for (const tag of ["MergeAsked", "Fixed", "ReviewFailed", "Stuck"]) expect(tags).not.toContain(tag);
  expect(seen.reviewed).toEqual([]);
};

it("p4: reviewed work with its planned draft record merges as PR 140 with the record under that number, asking nobody", async () => {
  const w = world();
  const kept = await ship(w);
  expectLanded(w, kept);
  expect(kept.events.filter((e) => e._tag === "ReviewPassed")).toHaveLength(1);
  expect(sh(w.origin, "show", `main:${NAMED}`)).toBe(RECORD.trim());
  const source = sh(w.origin, "show", "main:src/queue.ts");
  expect(source).toContain(NAMED);
  expect(source).toContain("queue = [1]");
}, 60_000);

it("p5: another .kalfa/ change beside the planned record waits for the owner's yes and is named", async () => {
  const cases: ReadonlyArray<{ readonly more: Edits; readonly names: string; readonly onto?: true }> = [
    { more: { [SETTINGS]: 'name = "jobs"\nstrict = false\n' }, names: SETTINGS },
    { more: { ".kalfa/notes.md": "Be kind to the builder.\n" }, names: ".kalfa/notes.md" },
    { more: { [OLD]: null, "docs/old-choice.md": OLD_TEXT }, names: OLD },
    // The existing record, moved onto the planned record's name.
    { more: { [OLD]: null, [DRAFT]: OLD_TEXT }, names: OLD, onto: true },
  ];
  for (const { more, names, onto } of cases) {
    const w = world(more);
    const { lane } = await ship(w);
    expect(w.merges).toEqual([]);
    expect(mainOf(w)).toBe(w.main);
    if (lane._tag !== "AwaitShipOk") throw new Error(`with ${names} changed, the lane is at ${lane._tag}`);
    const asked = lane.reasons.join("\n");
    expect(asked).toContain(names);
    // The plan did cover its own new record.
    if (!onto) expect(asked).not.toContain("use-a-queue");
  }
}, 120_000);

it("p7: a stop after the renamed commit is pushed and before it is saved ends in one rename commit and no second review", async () => {
  const w = world();
  const kept = await run(
    w,
    Effect.gen(function* () {
      yield* toMerge(w);
      const store = yield* Store;
      const stopping = Store.of({
        ...store,
        append: (at, issue, before, event, rules) =>
          event._tag === "RecordNamed" ? Effect.die("the machine stopped here") : store.append(at, issue, before, event, rules),
      });
      yield* Effect.exit(next(w.target).pipe(Effect.provideService(Store, stopping)));
      // The push is out, and the lane does not know of it.
      expect(headOnPr(w)).not.toBe(w.work);
      expect(filesOn(w, headOnPr(w))).toContain(NAMED);
      expect((yield* readNow).lane).toMatchObject({ _tag: "Ship", sha: w.work });
      expect(w.merges).toEqual([]);

      // The next run comes much later.
      process.env.GIT_AUTHOR_DATE = "2031-01-01T00:00:00Z";
      process.env.GIT_COMMITTER_DATE = "2031-01-01T00:00:00Z";
      yield* next(w.target);
      return yield* readNow;
    }),
  );
  expectLanded(w, kept);
  expect(kept.events.filter((e) => e._tag === "ReviewPassed")).toHaveLength(1);
  expect(sh(w.origin, "rev-list", "--count", `${w.work}..main`)).toBe("1");
}, 60_000);

it("p8: when main moves after the rename, the passed review is carried to the caught-up commit", async () => {
  const w = world();
  const kept = await run(
    w,
    Effect.gen(function* () {
      yield* toMerge(w);
      // The merge waits on its checks, with the record renamed.
      seen.ci = "pending";
      expect(yield* next(w.target)).toMatchObject({ mover: "wait", step: "Ship" });
      expect(filesOn(w, headOnPr(w))).toContain(NAMED);

      commit(w.root, { "src/other.ts": "export const other = 1;\n" });
      sh(w.root, "push", "-q", "origin", "main");
      seen.ci = "green";
      yield* next(w.target);
      return yield* readNow;
    }),
  );
  expectLanded(w, kept);
  expect(filesOn(w, "refs/heads/main")).toContain("src/other.ts");
  const last = kept.events.findLast((e) => e._tag === "ReviewPassed");
  if (last?._tag !== "ReviewPassed") throw new Error("no review is kept");
  expect(last.carried).toBeDefined();
  expect(last.sha).toBe(w.merges[0]?.sha);
}, 60_000);

it("p9: two draft records, or a numbered name that is taken, stop the lane with the reason and nothing merges", async () => {
  const cases: ReadonlyArray<Edits> = [
    { ".kalfa/decisions/0000-drop-the-cron.md": "# Drop the cron\n\nThe queue does its work.\n" },
    { [NAMED]: "# Another choice\n\nIt has this name already.\n" },
  ];
  for (const more of cases) {
    const w = world(more);
    const { lane } = await ship(w);
    expect(w.merges).toEqual([]);
    expect(mainOf(w)).toBe(w.main);
    if (lane._tag !== "Parked") throw new Error(`with ${Object.keys(more).join(", ")} added, the lane is at ${lane._tag}`);
    // The reason is about the record, in whatever words.
    expect(lane.reason).toMatch(/record|draft|0000-|0140-/i);
  }
}, 60_000);
