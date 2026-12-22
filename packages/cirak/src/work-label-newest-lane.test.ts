import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Fiber, Layer, Logger } from "effect";
import { describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { rulesOf } from "./config.ts";
import { Forge, ForgeError, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { move, say, type Target } from "./work.ts";

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 59;
const RULES_PR = 20;
const SHA = "a".repeat(40);

const config = {
  rounds: 3,
  ship: { ask: false },
  tests: { run: null },
  mutation: { on: false },
  checks: [],
} as unknown as Config;
const t: Target = { repo, issue: ISSUE, root: "/nowhere", config };

/** Holds one GitHub call: `reached` resolves once the call is made, and the call lands after `release`. */
type Gate = { readonly reached: Promise<void>; readonly release: () => void; readonly pass: () => Promise<void> };
const gate = (): Gate => {
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((r) => (reach = r));
  const released = new Promise<void>((r) => (release = r));
  return {
    reached,
    release: () => release(),
    pass: () => {
      reach();
      return released;
    },
  };
};

/**
 * A fake GitHub that keeps the issue's labels and every comment's number.
 * `holdPost` holds the first post to each number named; `holdLabel` holds the first label write.
 * While `refusing` is true, every post fails.
 */
const fakeGitHub = (holds: { readonly holdPost?: ReadonlyArray<readonly [number, Gate]>; readonly holdLabel?: Gate } = {}) => {
  const heldPosts = new Map<number, Gate>(holds.holdPost ?? []);
  let heldLabel = holds.holdLabel;
  const state = { refusing: false, posted: [] as Array<number>, labels: new Set<string>(["bug"]) };
  const no = () => Effect.die("not used in this test");
  const forge = Forge.of({
    canonical: no,
    defaultBranch: no,
    openPr: no,
    prFor: no,
    issue: no,
    issues: no,
    comment: (_repo: Repo, n: number, _body: string) =>
      Effect.gen(function* () {
        if (state.refusing) return yield* Effect.fail(new ForgeError({ operation: "comment", why: "GitHub failed (502)" }));
        const held = heldPosts.get(n);
        heldPosts.delete(n);
        if (held) yield* Effect.promise(() => held.pass());
        state.posted.push(n);
        return { url: `https://github.com/acme/web/issues/${n}#issuecomment-${state.posted.length}` };
      }),
    closeIssue: no,
    setLabel: (_repo: Repo, _n: number, label: string, prefix: string) =>
      Effect.gen(function* () {
        const held = heldLabel;
        heldLabel = undefined;
        if (held) yield* Effect.promise(() => held.pass());
        for (const old of [...state.labels]) if (old.startsWith(prefix)) state.labels.delete(old);
        state.labels.add(label);
      }),
    pr: no,
    login: no,
    reviews: no,
    checkRuns: no,
    merge: no,
  } as unknown as Forge["Service"]);
  return {
    forge,
    state,
    postsOn: (n: number) => state.posted.filter((p) => p === n).length,
    cirakLabels: () => [...state.labels].filter((l) => l.startsWith("cirak:")),
  };
};
type FakeGitHub = ReturnType<typeof fakeGitHub>;

const run = <A>(github: FakeGitHub, effect: Effect.Effect<A, unknown, Store | Forge>): Promise<A> => {
  const quiet = Logger.layer([Logger.make(() => {})]);
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), quiet);
  return Effect.runPromise(
    effect.pipe(Effect.provideService(Forge, github.forge), Effect.provide(layer)) as Effect.Effect<A, unknown, never>,
  );
};

/** A fresh read of the ledger. */
const ledgerNow = Effect.gen(function* () {
  const store = yield* Store;
  return yield* store.read(repo, ISSUE, rulesOf(config));
});

/** Saves events straight on the ledger until the rule changes on PR 20 are in review. */
const atRulesReview = Effect.gen(function* () {
  const store = yield* Store;
  const events: ReadonlyArray<Event> = [
    { _tag: "Triaged", doneWhen: ["it works"] },
    { _tag: "Planned", plan: "the plan", exam: [{ path: "AGENTS.md", change: "add a rule", why: "the owner asked" }] },
    { _tag: "PlanApproved" },
    { _tag: "ExamLanded", pr: RULES_PR, sha: SHA, files: ["AGENTS.md"] },
  ];
  let kept: Kept = yield* ledgerNow;
  for (const event of events) kept = yield* store.append(repo, ISSUE, kept, event, rulesOf(config));
  return kept;
});

/** The first move: the review of the rule changes passes. Its own step waits on the owner. */
const reviewPasses = (kept: Kept) => move(t, kept, { _tag: "ExamReviewed", sha: SHA });
/** The second move: the owner's yes. It reads the ledger itself, so it runs after the first one saved. */
const ownerApproves = say(t, "approve");

describe("the issue label follows the newest step in the ledger", () => {
  it("p1: a review whose PR comment is held until after the owner's approve leaves the label cirak:exammerge", async () => {
    const post = gate();
    const github = fakeGitHub({ holdPost: [[RULES_PR, post]] });
    const after = await run(
      github,
      Effect.gen(function* () {
        const kept = yield* atRulesReview;
        const first = yield* Effect.forkChild(reviewPasses(kept));
        yield* Effect.promise(() => post.reached);
        yield* ownerApproves;
        expect(github.postsOn(RULES_PR)).toBe(0);
        post.release();
        yield* Fiber.join(first);
        return yield* ledgerNow;
      }),
    );
    expect(github.postsOn(RULES_PR)).toBe(1);
    expect(github.postsOn(ISSUE)).toBe(2);
    expect(after.lane._tag).toBe("ExamMerge");
    expect(github.cirakLabels()).toEqual(["cirak:exammerge"]);
  });

  it("p2: a first move's label write that lands after the second move finished does not leave its old label", async () => {
    const label = gate();
    const github = fakeGitHub({ holdLabel: label });
    const after = await run(
      github,
      Effect.gen(function* () {
        const kept = yield* atRulesReview;
        const first = yield* Effect.forkChild(reviewPasses(kept));
        yield* Effect.promise(() => label.reached);
        yield* ownerApproves;
        label.release();
        yield* Fiber.join(first);
        return yield* ledgerNow;
      }),
    );
    expect(after.lane._tag).toBe("ExamMerge");
    expect(github.cirakLabels()).toEqual(["cirak:exammerge"]);
  });

  it("p3: when the first move finishes before the second move's held comment lands, the label is the second move's", async () => {
    const firstPost = gate();
    const secondPost = gate();
    // The first move is held on the PR, so the first post to the issue is the second move's.
    const github = fakeGitHub({ holdPost: [[RULES_PR, firstPost], [ISSUE, secondPost]] });
    const after = await run(
      github,
      Effect.gen(function* () {
        let secondDone = false;
        const kept = yield* atRulesReview;
        const first = yield* Effect.forkChild(reviewPasses(kept));
        yield* Effect.promise(() => firstPost.reached);
        const second = yield* Effect.forkChild(ownerApproves.pipe(Effect.tap(() => Effect.sync(() => (secondDone = true)))));
        yield* Effect.promise(() => secondPost.reached);
        firstPost.release();
        yield* Fiber.join(first);
        expect(secondDone).toBe(false);
        secondPost.release();
        yield* Fiber.join(second);
        return yield* ledgerNow;
      }),
    );
    expect(after.lane._tag).toBe("ExamMerge");
    expect(github.cirakLabels()).toEqual(["cirak:exammerge"]);
  });

  it("p4: a second move whose comment GitHub refuses still leaves its own step's label", async () => {
    const github = fakeGitHub();
    const after = await run(
      github,
      Effect.gen(function* () {
        const kept = yield* atRulesReview;
        yield* reviewPasses(kept);
        expect(github.cirakLabels()).toEqual(["cirak:needs-you"]);
        github.state.refusing = true;
        yield* ownerApproves;
        return yield* ledgerNow;
      }),
    );
    expect(after.lane._tag).toBe("ExamMerge");
    expect(github.cirakLabels()).toEqual(["cirak:exammerge"]);
  });

  it("p5: a second move posts its comment and finishes while the first move's comment is still held", async () => {
    const post = gate();
    const github = fakeGitHub({ holdPost: [[RULES_PR, post]] });
    await run(
      github,
      Effect.gen(function* () {
        let firstDone = false;
        const kept = yield* atRulesReview;
        const first = yield* Effect.forkChild(reviewPasses(kept).pipe(Effect.tap(() => Effect.sync(() => (firstDone = true)))));
        yield* Effect.promise(() => post.reached);
        // With a queue or a lock around the posts this never returns, and the test times out.
        const lane = yield* ownerApproves;
        expect(lane._tag).toBe("ExamMerge");
        expect(github.postsOn(ISSUE)).toBe(1);
        expect(github.postsOn(RULES_PR)).toBe(0);
        expect(firstDone).toBe(false);
        post.release();
        yield* Fiber.join(first);
      }),
    );
  });

  it("p6: a move whose comments GitHub refuses still succeeds and keeps its event in the ledger", async () => {
    const github = fakeGitHub();
    github.state.refusing = true;
    const { moved, after } = await run(
      github,
      Effect.gen(function* () {
        const kept = yield* atRulesReview;
        const moved = yield* reviewPasses(kept);
        return { moved, after: yield* ledgerNow };
      }),
    );
    expect(github.state.posted).toEqual([]);
    expect(moved.lane._tag).toBe("AwaitExamOk");
    expect(after.lane._tag).toBe("AwaitExamOk");
    expect(after.events.at(-1)?._tag).toBe("ExamReviewed");
  });
});
