import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean } from "./lean.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { next, say, type Target } from "./work.ts";

/** Git, the checks and GitHub's own check as this test sets them. `main`: a commit that taking main in will make, or null. */
const world = vi.hoisted(() => ({
  head: "",
  main: null as string | null,
  ci: "green" as "green" | "pending",
  checked: [] as Array<string>,
  reviewed: [] as Array<string>,
}));

vi.mock("./local.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./local.ts")>()),
  catchUp: () => {
    if (world.main === null || world.head === world.main) return { _tag: "Current", head: world.head };
    world.head = world.main;
    return { _tag: "Merged", sha: world.main };
  },
  tipOf: () => world.head,
  publishLane: () => {},
  fetchBase: () => "b".repeat(40),
  baseTip: () => "b".repeat(40),
  testedOn: () => "b".repeat(40),
  onBase: () => true,
  committed: () => null,
  changedFiles: () => ["src/parser.ts"],
  diffOf: () => "",
  sweep: () => 0,
}));
vi.mock("./check.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./check.ts")>()),
  checkAt: async (_root: string, sha: string) => {
    world.checked.push(sha);
    return { _tag: "Green" };
  },
}));
vi.mock("./review.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./review.ts")>()),
  // A review starts by packing its commit. Seeing that is enough here, so it ends there.
  packReview: (_root: string, given: { readonly head: string }) => {
    world.reviewed.push(given.head);
    throw new Error("the reviewer is not part of this test");
  },
}));
vi.mock("./logs.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./logs.ts")>()),
  childSpends: () => [],
}));

const repo: Repo = { owner: "acme", name: "parser" };
const issue = 96;
const PR = 7;
const STOPPED = "a".repeat(40);
const CAUGHT_UP = "d".repeat(40);
const PUSHED = "e".repeat(40);
const LANDED = "c".repeat(40);

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cirak-as-is-"));
  Object.assign(world, { head: STOPPED, main: null, ci: "green", checked: [], reviewed: [] });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

/** Runs `work` on a fake clock: each time it only sleeps, the clock goes to the end of that sleep. */
const onClock = async <A>(work: () => Promise<A>): Promise<A> => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const start = Date.now();
  let done = false;
  const running = work();
  running.then(() => { done = true; }, () => { done = true; });
  while (!done) {
    if (Date.now() - start > 60 * 60_000) throw new Error("the merge step did not end");
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (!done && vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
  }
  vi.useRealTimers();
  return running;
};

const planned: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["every line is kept", "blank lines are kept"] },
  { _tag: "Planned", plan: "Keep the lines" },
  { _tag: "PlanApproved" },
];
// The second done-when line never passes a review.
const failed: Event = {
  _tag: "ReviewFailed",
  sha: STOPPED,
  findings: ["blank lines are lost"],
  rows: [{ id: "c1", version: 1, grade: "pass" }, { id: "c2", version: 1, grade: "fail" }],
  breaks: [false],
};
const checks: Event = { _tag: "ChecksPassed", sha: STOPPED };

const harness = <X>(effect: Effect.Effect<X, unknown, Store | Forge | Lean>) => {
  const merges: Array<{ readonly pr: number; readonly sha: string }> = [];
  const no = () => Effect.die("not used in this test");
  const forge = {
    canonical: no, issues: no, login: no, reviews: no, checkRuns: no,
    githubChecks: () => Effect.sync(() => ({ complete: true, contexts: [{ kind: "check", name: "suite", required: true, state: world.ci }] })),
    defaultBranch: () => Effect.succeed("main"),
    prFor: () => Effect.succeed(null),
    openPr: () => Effect.succeed(PR),
    issue: () => Effect.succeed({ title: "Parser", body: "Keep the lines", url: "https://github.com/acme/parser/issues/96", open: true }),
    pr: () => Effect.sync(() => ({ head: world.head, branch: "cirak-96", state: "open", merged: null, url: "https://github.com/acme/parser/pull/7" })),
    comment: () => Effect.succeed({ url: "https://github.com/acme/parser/issues/96#issuecomment-1" }),
    setLabel: () => Effect.void,
    closeIssue: () => Effect.void,
    merge: (_repo: Repo, ready: { readonly pr: number; readonly sha: string }) =>
      Effect.sync(() => {
        merges.push({ pr: ready.pr, sha: ready.sha });
        return LANDED;
      }),
  } as unknown as Forge["Service"];
  return Effect.runPromise(
    effect.pipe(
      Effect.provideService(Forge, forge),
      Effect.provideService(Lean, { run: () => Effect.die("no agent runs in this test") } as unknown as Lean["Service"]),
      Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
    ) as Effect.Effect<X, unknown, never>,
  ).then((value) => ({ value, merges }));
};

const readNow = (config: Config) =>
  Effect.gen(function* () {
    return yield* (yield* Store).read(repo, issue, rulesOf(config));
  });
/** Brings the lane to its stop, and takes the work as it is. Answers how many events the lane holds then. */
const taken = (target: Target, events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    let kept: Kept = yield* readNow(target.config);
    for (const event of events) kept = yield* store.append(repo, issue, kept, event, rulesOf(target.config));
    expect(kept.lane._tag).toBe("Parked");
    const lane = yield* say(target, "approve");
    expect(lane._tag).toBe("Check");
    return (yield* readNow(target.config)).events.length;
  });

const local: Config = { ...defaults, github: "none", checks: [{ name: "parser", run: ["node", "test.js"] }] };

it("p3: work taken as it is goes from passing checks to publish and merge with no review, a done-when line never passed", async () => {
  const config: Config = { ...local, tests: { ...defaults.tests, run: ["vitest"] }, mutation: { ...defaults.mutation, on: true } };
  const target: Target = { repo, issue, root, config };
  const mutated: Event = { _tag: "Mutated", sha: STOPPED, found: 0, ran: 0, killed: 0, compileErrors: 0, known: 0, survived: [] };
  world.main = CAUGHT_UP;
  const { value, merges } = await harness(
    Effect.gen(function* () {
      const at = yield* taken(target, [
        ...planned,
        { _tag: "Built" },
        checks,
        mutated,
        failed,
        { _tag: "TestsWritten", sha: STOPPED, files: ["src/blank.test.ts"], checked: [] },
        { _tag: "Fixed" },
        checks,
        mutated,
        failed,
      ]);
      yield* next(target);
      const kept = yield* readNow(config);
      return { lane: kept.lane, since: kept.events.slice(at).map((e) => e._tag) };
    }),
  );
  // The checks ran again, on the work with main in it.
  expect(world.checked).toEqual([CAUGHT_UP]);
  expect(value.since).toContain("Published");
  expect(value.since).not.toContain("ReviewPassed");
  expect(value.since).not.toContain("ReviewFailed");
  expect(world.reviewed).toEqual([]);
  expect(merges).toEqual([{ pr: PR, sha: CAUGHT_UP }]);
  expect(value.lane._tag).toBe("Done");
});

it("p4: a commit pushed after the work was taken as it is gets checked and reviewed, not merged on the old yes", async () => {
  const target: Target = { repo, issue, root, config: { ...local, github: "every" } };
  const stop: ReadonlyArray<Event> = [...planned, { _tag: "Built", pr: PR }, checks, failed, { _tag: "Fixed" }, checks, failed];

  // Pushed while the merge waits on a GitHub check.
  world.ci = "pending";
  const waiting = await onClock(() => harness(
    Effect.gen(function* () {
      yield* taken(target, stop);
      const before = yield* next(target);
      expect(before).toMatchObject({ mover: "wait", step: "Ship" });
      expect(world.reviewed).toEqual([]);
      world.head = PUSHED;
      world.ci = "green";
      yield* next(target);
    }),
  ));
  expect(waiting.merges).toEqual([]);
  expect(world.checked).toContain(PUSHED);
  expect(world.reviewed).toContain(PUSHED);

  // Pushed right after the yes, before the checks run again.
  Object.assign(world, { head: STOPPED, ci: "green", checked: [], reviewed: [] });
  const early = await harness(
    Effect.gen(function* () {
      yield* taken(target, stop);
      world.head = PUSHED;
      yield* next(target);
    }),
  );
  expect(early.merges).toEqual([]);
  expect(world.checked).toContain(PUSHED);
  expect(world.reviewed).toContain(PUSHED);
});
