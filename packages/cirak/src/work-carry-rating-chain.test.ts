import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { noiseOf } from "./ratings.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { rate, type Target } from "./work.ts";

// Review findings on #62 (c7): a rating made on a carried review must reach the original review's point,
// after any number of carries, and even when another review used the same commit.

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const S0 = "0".repeat(40);
const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);
const SHA3 = "c".repeat(40);
const BASE = "e".repeat(40);
const BASE2 = "f".repeat(40);
const BASE3 = "d".repeat(40);

const config = {
  rounds: 3,
  ship: { ask: false },
  tests: { run: null },
  mutation: { on: false },
  checks: [],
} as unknown as Config;
const t: Target = { repo, issue: ISSUE, root: "/nowhere", config };

const no = () => Effect.die("not used in this test");
const forge = Forge.of({
  canonical: no,
  defaultBranch: no,
  openPr: no,
  prFor: no,
  issue: no,
  issues: no,
  comment: () => Effect.succeed({ url: "https://github.com/acme/web/pull/12#issuecomment-1" }),
  closeIssue: no,
  setLabel: () => Effect.void,
  pr: no,
  login: no,
  reviews: no,
  checkRuns: no,
  merge: no,
} as unknown as Forge["Service"]);

const run = <A>(effect: Effect.Effect<A, unknown, Store | Forge>) =>
  Effect.runPromise(
    effect.pipe(Effect.provideService(Forge, forge), Effect.provide(testLayer.pipe(Layer.provide(MemoryLedger.layer())))) as Effect.Effect<A, unknown, never>,
  );

const append = (events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const rules = rulesOf(config);
    let kept: Kept = yield* store.read(repo, ISSUE, rules);
    for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e, rules);
    return kept;
  });

const readBack = Effect.gen(function* () {
  const store = yield* Store;
  const kept = yield* store.read(repo, ISSUE, rulesOf(config));
  const ratings = yield* store.ratings(repo);
  return { events: kept.events, ratings };
});

const adviceA = "[tests-prove-it] src/lock.ts:20 — the test could assert the exact message — shows: read it — wants: the whole message";
const adviceB = "[tests-prove-it] src/label.ts:7 — the test could name the step — shows: read it — wants: the step's name in the assertion";

describe("a rating on a carried review reaches the original point", () => {
  it("p1: noise on advice, carried twice (A to B, B to C), then fix on C: the original point leaves the noise list", async () => {
    const judged = [
      { id: "c1", version: 1 },
      { id: "c2", version: 1 },
    ];
    const value = await run(
      Effect.gen(function* () {
        yield* append([
          { _tag: "Triaged", doneWhen: ["the parser keeps every line", "the label follows the step"] },
          { _tag: "Planned", plan: "the plan" },
          { _tag: "PlanApproved" },
          { _tag: "Built", pr: 12 },
          { _tag: "ChecksPassed", sha: SHA },
          { _tag: "ReviewPassed", sha: SHA, base: BASE, judged, advice: [adviceA] } as Event,
        ]);
        yield* rate(t, 1, "noise");
        // Each carry names the review it carried: its immediate predecessor.
        yield* append([
          { _tag: "MainMoved" },
          { _tag: "ChecksPassed", sha: SHA2 },
          { _tag: "ReviewPassed", sha: SHA2, base: BASE2, judged, advice: [adviceA], carried: SHA } as Event,
          { _tag: "MainMoved" },
          { _tag: "ChecksPassed", sha: SHA3 },
          { _tag: "ReviewPassed", sha: SHA3, base: BASE3, judged, advice: [adviceA], carried: SHA2 } as Event,
        ]);
        yield* rate(t, 1, "fix");
        return yield* readBack;
      }),
    );
    expect(noiseOf(ISSUE, value.events, value.ratings)).not.toContain(adviceA);
  });

  it("p2: the last task's review and the whole-change review share a commit; fix on the carried whole-change review corrects its own advice", async () => {
    const value = await run(
      Effect.gen(function* () {
        yield* append([
          { _tag: "Triaged", doneWhen: ["the parser keeps every line", "the label follows the step"] },
          {
            _tag: "Planned",
            plan: "the plan",
            tasks: [
              { title: "the parser", criteria: ["c1"], files: ["src/lock.ts"] },
              { title: "the label", criteria: ["c2"], files: ["src/label.ts"] },
            ],
          } as Event,
          { _tag: "PlanApproved" },
          { _tag: "TaskBuilt" },
          { _tag: "ChecksPassed", sha: S0 },
          { _tag: "ReviewPassed", sha: S0, base: BASE, judged: [{ id: "c1", version: 1 }] } as Event,
          { _tag: "Built", pr: 12 },
          { _tag: "ChecksPassed", sha: SHA },
          // The last task's review, then the whole change's review, at the same commit.
          { _tag: "ReviewPassed", sha: SHA, base: BASE, judged: [{ id: "c2", version: 1 }], advice: [adviceA] } as Event,
          {
            _tag: "ReviewPassed",
            sha: SHA,
            base: BASE,
            judged: [
              { id: "c1", version: 1 },
              { id: "c2", version: 1 },
            ],
            advice: [adviceB],
          } as Event,
        ]);
        yield* rate(t, 1, "noise");
        yield* append([
          { _tag: "MainMoved" },
          { _tag: "ChecksPassed", sha: SHA2 },
          {
            _tag: "ReviewPassed",
            sha: SHA2,
            base: BASE2,
            judged: [
              { id: "c1", version: 1 },
              { id: "c2", version: 1 },
            ],
            advice: [adviceB],
            carried: SHA,
          } as Event,
        ]);
        yield* rate(t, 1, "fix");
        return yield* readBack;
      }),
    );
    expect(noiseOf(ISSUE, value.events, value.ratings)).not.toContain(adviceB);
  });
});
