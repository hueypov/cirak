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

// Review finding on #62: a carried review must keep its advice's rating identity, so a corrected rating replaces
// the earlier one.

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);
const BASE = "e".repeat(40);
const BASE2 = "f".repeat(40);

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

const advice = "[tests-prove-it] src/lock.ts:20 — the test could assert the exact message — shows: read it — wants: the whole message";
const judged = [
  { id: "c1", version: 1 },
  { id: "c2", version: 1 },
];

describe("a carried review keeps its advice's rating", () => {
  it("p5: noise on advice, a carry to a main-only head, then fix on the same item: the next review no longer gets it as noise", async () => {
    const value = await run(
      Effect.gen(function* () {
        yield* append([
          { _tag: "Triaged", doneWhen: ["the parser keeps every line", "the label follows the step"] },
          { _tag: "Planned", plan: "the plan" },
          { _tag: "PlanApproved" },
          { _tag: "Built", pr: 12 },
          { _tag: "ChecksPassed", sha: SHA },
          { _tag: "ReviewPassed", sha: SHA, base: BASE, judged, advice: [advice] } as Event,
        ]);
        yield* rate(t, 1, "noise");
        // Only main moved: the passing review is carried to the new head, as the carry writes it today.
        yield* append([
          { _tag: "MainMoved" },
          { _tag: "ChecksPassed", sha: SHA2 },
          { _tag: "ReviewPassed", sha: SHA2, base: BASE2, judged, advice: [advice], carried: SHA } as Event,
        ]);
        yield* rate(t, 1, "fix");
        const store = yield* Store;
        const kept = yield* store.read(repo, ISSUE, rulesOf(config));
        const ratings = yield* store.ratings(repo);
        return { events: kept.events, ratings };
      }),
    );
    expect(noiseOf(ISSUE, value.events, value.ratings)).not.toContain(advice);
  });
});
