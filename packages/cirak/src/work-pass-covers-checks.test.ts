import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event, Lane } from "./lane.ts";
import { Lean, LeanError } from "./lean.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { branchOf, next, say, type Target } from "./work.ts";

// The merge trusts a recorded clean pass only when it covers the checks set then (issue #143). Git and the checks are
// real; GitHub and the reviewer are stand-ins, and the ledger is in memory. The settings may differ between two `next`.

// No test reads this machine's own Claude logs.
vi.mock("./logs.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./logs.ts")>()),
  childSpends: () => [],
}));

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 8;
const PR = 7;
const FILE = "src/posts.ts";

const ENV = ["CIRAK_HOME", "HOME"] as const;
const made: Array<string> = [];
let saved: ReadonlyArray<string | undefined> = [];
beforeEach(() => {
  saved = ENV.map((name) => process.env[name]);
});
afterEach(() => {
  ENV.forEach((name, i) => {
    const was = saved[i];
    if (was === undefined) delete process.env[name];
    else process.env[name] = was;
  });
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** One command of the project: it logs its label and the commit, outside the copies, then passes or fails. */
const SCRIPT = `echo "$2 $(git rev-parse HEAD)" >> "$1"
[ "$3" = pass ]
`;

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const commit = (at: string, files: Readonly<Record<string, string>>): string => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), text);
  }
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", "posts");
  return sh(at, "rev-parse", "HEAD");
};

type Ran = { readonly label: string; readonly commit: string };
/** `label`: what its command logs, the check's name when left out. Another label is another command. */
type Check = { readonly name: string; readonly label?: string; readonly does?: "pass" | "fail" };
type World = {
  readonly origin: string;
  /** The commit on the PR's branch. */
  readonly sha: string;
  readonly branch: string;
  /** The project with these settings, each time in new objects, as a new `cirak next` reads them. */
  readonly set: (checks: ReadonlyArray<Check>, install?: string) => Target;
  /** Lands a commit with these settings on origin's default branch, and answers it. */
  readonly land: (target: Target) => string;
  readonly ran: () => ReadonlyArray<Ran>;
};

/** A project with a bare origin and one commit on PR 7's branch. */
const world = (): World => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-pass-covers-"));
  made.push(dir);
  const owner = join(dir, "owner");
  mkdirSync(owner);
  process.env.HOME = owner;
  process.env.CIRAK_HOME = join(dir, "cirak");

  const origin = join(dir, "r.git");
  const root = join(dir, "r");
  const log = join(dir, "log");
  const script = join(dir, "command.sh");
  writeFileSync(log, "");
  writeFileSync(script, SCRIPT);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  sh(root, "config", "user.email", "t@t");
  sh(root, "config", "user.name", "t");
  sh(root, "config", "commit.gpgsign", "false");
  commit(root, { [FILE]: "export const post = () => 0;\n" });
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  sh(root, "fetch", "-q", "origin", "+refs/heads/main:refs/cirak/base");

  const command = (label: string, does: "pass" | "fail") => ["sh", script, log, label, does];
  const set = (checks: ReadonlyArray<Check>, install = "install"): Target => {
    const config: Config = {
      ...defaults,
      github: "none",
      within: 60,
      // The lane stops for the owner's yes before the merge.
      ship: { ...defaults.ship, ask: true },
      install: command(install, "pass"),
      checks: checks.map(({ name, label = name, does = "pass" }) => ({ name, run: command(label, does) })),
    };
    return { repo, issue: ISSUE, root, config };
  };
  const branch = branchOf(set([]));

  const copy = join(dir, "copy");
  sh(root, "worktree", "add", "--detach", "--quiet", copy, "main");
  const sha = commit(copy, { [FILE]: "export const post = () => 1;\n" });
  sh(root, "push", "-q", "origin", `${sha}:refs/heads/${branch}`);
  sh(root, "update-ref", `refs/cirak/lane/${ISSUE}`, sha);
  // As GitHub does, the PR's own ref follows its branch.
  sh(origin, "symbolic-ref", `refs/pull/${PR}/head`, `refs/heads/${branch}`);

  const land = (target: Target): string => {
    const at = join(dir, "landing");
    sh(root, "worktree", "add", "--detach", "--quiet", at, "main");
    const text = target.config.checks.map((c) => `[[checks.run]]\nname = ${JSON.stringify(c.name)}\nrun = ${JSON.stringify(c.run)}\n`).join("\n");
    const landed = commit(at, { ".cirak.toml": text });
    sh(root, "push", "-q", "origin", `${landed}:refs/heads/main`);
    return landed;
  };
  const ran = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line): Ran => {
        const [label, at] = line.split(" ");
        return { label: label!, commit: at! };
      });
  return { origin, sha, branch, set, land, ran };
};

const labelsAt = (ran: ReadonlyArray<Ran>, sha: string) => ran.filter((r) => r.commit === sha).map((r) => r.label);
const timesAt = (ran: ReadonlyArray<Ran>, label: string, sha: string) => labelsAt(ran, sha).filter((l) => l === label).length;

/** The work is on its PR, and the Check step is next. */
const toCheck: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once" },
  { _tag: "PlanApproved" },
  { _tag: "Built", pr: PR },
];
/** The rule changes are on their own PR, and their checks and review are next. */
const toExamReview = (sha: string): ReadonlyArray<Event> => [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once", exam: [{ path: FILE, change: "post one time", why: "the owner asked" }] },
  { _tag: "PlanApproved" },
  { _tag: "ExamLanded", pr: PR, sha, files: [FILE] },
];

/** A review sheet that passes the one line it judges. */
const PASSING = {
  rows: [{ id: "c1", grade: "pass", where: [{ file: FILE, first: 1, last: 1 }], says: "read the changed line", limit: null }],
  findings: [],
  skipped: [],
  gaps: [],
};

type Merge = { readonly pr: number; readonly sha: string; readonly before: ReadonlyArray<Ran> };
type How = {
  /** The settings of a `next` that runs until the lane stops for a yes. Left out: the lane already waits for it. */
  readonly first?: Target;
  /** The settings of the `next` after the owner's yes. */
  readonly then: Target;
  /** Happens once, inside the first `next`: its settings are read, and its first step has not looked at git yet. */
  readonly meanwhile?: () => void;
};

/** Runs `cirak next` on a lane that holds `events`, with the owner's yes before the last one. */
const drive = (w: World, events: ReadonlyArray<Event>, how: How) => {
  const merges: Array<Merge> = [];
  let meanwhile = how.meanwhile;
  const no = () => Effect.die("not used in this test");
  const forge = Forge.of({
    canonical: no,
    login: no,
    reviews: no,
    openPr: no,
    issues: no,
    checkRuns: () => Effect.succeed([]),
    postStatus: () => Effect.void,
    defaultBranch: () => Effect.succeed("main"),
    prFor: () => Effect.succeed(PR),
    issue: () => Effect.succeed({ title: "Post once", body: "posts once", open: true, url: `https://github.com/o/r/issues/${ISSUE}` }),
    comment: () => Effect.succeed({ url: `https://github.com/o/r/issues/${ISSUE}#issuecomment-1` }),
    setLabel: () => Effect.void,
    closeIssue: () => Effect.void,
    pr: () =>
      Effect.sync(() => {
        const now = meanwhile;
        meanwhile = undefined;
        now?.();
        return {
          head: sh(w.origin, "rev-parse", `refs/heads/${w.branch}`),
          branch: w.branch,
          state: "open",
          merged: null,
          url: `https://github.com/o/r/pull/${PR}`,
        };
      }),
    merge: (_repo: Repo, ready: { readonly pr: number; readonly sha: string }) =>
      Effect.sync(() => {
        merges.push({ pr: ready.pr, sha: ready.sha, before: w.ran() });
        return "c".repeat(40);
      }),
  } as unknown as Forge["Service"]);
  const lean = Lean.of({
    run: () =>
      how.first === undefined
        ? Effect.fail(new LeanError({ kind: "failed", why: "no model in this test", usd: null, usage: null }))
        : Effect.succeed({ session: "s1", form: PASSING, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 }),
  } as unknown as Lean["Service"]);
  const rules = rulesOf(how.then.config);
  const work = Effect.gen(function* () {
    const store = yield* Store;
    let kept: Kept = yield* store.read(repo, ISSUE, rules);
    for (const event of events) kept = yield* store.append(repo, ISSUE, kept, event, rules);
    if (how.first !== undefined) yield* next(how.first);
    const stop: { readonly lane: Lane; readonly ran: ReadonlyArray<Ran>; readonly merges: number } = {
      lane: (yield* store.read(repo, ISSUE, rules)).lane,
      ran: w.ran(),
      merges: merges.length,
    };
    yield* say(how.then, "approve");
    yield* next(how.then);
    const after = yield* store.read(repo, ISSUE, rules);
    return { stop, lane: after.lane, merges };
  }).pipe(
    Effect.provideService(Forge, forge),
    Effect.provideService(Lean, lean),
    Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
  );
  return Effect.runPromise(work);
};

const mergedOf = (merges: ReadonlyArray<Merge>) => merges.map(({ pr, sha }) => ({ pr, sha }));
const TEST: Check = { name: "test" };
const LINT: Check = { name: "lint" };

describe("the merge trusts a recorded pass only when it covers the checks set now", { timeout: 60_000 }, () => {
  it("p1: a check that lands on the default branch after `next` started runs at the PR's commit before the merge", async () => {
    const w = world();
    const both = w.set([TEST, LINT]);
    let landed = "";
    const { stop, lane, merges } = await drive(w, toCheck, {
      first: w.set([TEST]),
      meanwhile: () => {
        landed = w.land(both);
      },
      then: both,
    });
    const head = sh(w.origin, "rev-parse", `refs/heads/${w.branch}`);
    // The story so far: the work took the new default branch in, passed there with the old settings, and waits for a yes.
    expect(sh(w.origin, "merge-base", landed, head)).toBe(landed);
    expect(stop.lane._tag).toBe("AwaitShipOk");
    expect(stop.merges).toBe(0);
    expect(timesAt(stop.ran, "test", head)).toBe(1);
    expect(timesAt(stop.ran, "lint", head)).toBe(0);

    expect(mergedOf(merges)).toEqual([{ pr: PR, sha: head }]);
    expect(timesAt(merges[0]!.before, "lint", head)).toBeGreaterThanOrEqual(1);
    expect(lane._tag).toBe("Done");
  });

  it("p2: a check added since the pass that fails at the PR's commit keeps the PR from merging", async () => {
    const w = world();
    const { stop, lane, merges } = await drive(w, toCheck, { first: w.set([TEST]), then: w.set([TEST, { ...LINT, does: "fail" }]) });
    expect(stop.lane._tag).toBe("AwaitShipOk");
    expect(merges).toEqual([]);
    expect(lane._tag).not.toBe("Done");
    // It is the check's result that holds the merge back.
    expect(timesAt(w.ran(), "lint", w.sha)).toBeGreaterThanOrEqual(1);
  });

  it("p3: a changed check command or install command makes the checks run with the current commands before the merge", async () => {
    const checks: ReadonlyArray<Check> = [{ name: "typecheck" }, TEST];
    const changes = [
      { what: "check command", then: (w: World) => w.set([{ name: "typecheck" }, { name: "test", label: "test-new" }]), runs: ["typecheck", "test-new"], old: "test" },
      { what: "install command", then: (w: World) => w.set(checks, "install-new"), runs: ["install-new", "typecheck", "test"], old: "install" },
    ];
    for (const { what, then, runs, old } of changes) {
      const w = world();
      const { stop, merges } = await drive(w, toCheck, { first: w.set(checks), then: then(w) });
      expect(stop.lane._tag, what).toBe("AwaitShipOk");
      expect(mergedOf(merges), what).toEqual([{ pr: PR, sha: w.sha }]);
      const since = labelsAt(merges[0]!.before.slice(stop.ran.length), w.sha);
      expect(since, what).toEqual(expect.arrayContaining(runs));
      expect(since, what).not.toContain(old);
    }
  });

  it("p4: a clean pass from an older çırak, which does not say what ran, has every check run before the merge", async () => {
    const older: ReadonlyArray<{ readonly what: string; readonly events: (sha: string) => ReadonlyArray<Event> }> = [
      {
        what: "the work's PR",
        events: (sha) => [
          ...toCheck,
          { _tag: "ChecksPassed", sha, clean: true },
          { _tag: "ReviewPassed", sha, judged: [{ id: "c1", version: 1 }] },
        ],
      },
      { what: "the rule changes' PR", events: (sha) => [...toExamReview(sha), { _tag: "ExamReviewed", sha, clean: true }] },
    ];
    for (const { what, events } of older) {
      const w = world();
      const { merges } = await drive(w, events(w.sha), { then: w.set([TEST, LINT]) });
      expect(mergedOf(merges), what).toEqual([{ pr: PR, sha: w.sha }]);
      for (const name of ["test", "lint"]) expect(timesAt(merges[0]!.before, name, w.sha), `${what}: ${name}`).toBeGreaterThanOrEqual(1);
    }
  });

  it("p5: a check added after the rule changes' own PR passed runs at that PR's commit before it merges", async () => {
    const w = world();
    const { stop, merges } = await drive(w, toExamReview(w.sha), { first: w.set([TEST]), then: w.set([TEST, LINT]) });
    expect(stop.lane._tag).toBe("AwaitExamOk");
    expect(timesAt(stop.ran, "test", w.sha)).toBe(1);
    expect(mergedOf(merges)).toEqual([{ pr: PR, sha: w.sha }]);
    expect(timesAt(merges[0]!.before, "lint", w.sha)).toBeGreaterThanOrEqual(1);
  });

  it("p6: with the same checks and install after the yes, the PR merges with each check run exactly once at its commit", async () => {
    const w = world();
    const { stop, lane, merges } = await drive(w, toCheck, { first: w.set([TEST, LINT]), then: w.set([TEST, LINT]) });
    expect(stop.lane._tag).toBe("AwaitShipOk");
    expect(mergedOf(merges)).toEqual([{ pr: PR, sha: w.sha }]);
    expect(lane._tag).toBe("Done");
    for (const name of ["test", "lint"]) expect(timesAt(w.ran(), name, w.sha), name).toBe(1);
  });

  it("p7: with fewer checks, or the same ones in another order, the PR merges with no check run again", async () => {
    const changes: ReadonlyArray<{ readonly what: string; readonly then: ReadonlyArray<Check> }> = [
      { what: "fewer", then: [LINT] },
      { what: "another order", then: [LINT, TEST] },
    ];
    for (const { what, then } of changes) {
      const w = world();
      const { stop, merges } = await drive(w, toCheck, { first: w.set([TEST, LINT]), then: w.set(then) });
      expect(stop.lane._tag, what).toBe("AwaitShipOk");
      expect(mergedOf(merges), what).toEqual([{ pr: PR, sha: w.sha }]);
      for (const name of ["test", "lint"]) expect(timesAt(w.ran(), name, w.sha), `${what}: ${name}`).toBe(1);
    }
  });
});
