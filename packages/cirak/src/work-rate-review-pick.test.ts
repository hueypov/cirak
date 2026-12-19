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

// Which review `rate` rates: the last one with points, and for a carried one, the review it was carried from.

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);
const SHA3 = "c".repeat(40);
const GONE = "d".repeat(40);
const BASE = "e".repeat(40);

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

const noiseNow = Effect.gen(function* () {
  const store = yield* Store;
  const kept = yield* store.read(repo, ISSUE, rulesOf(config));
  const ratings = yield* store.ratings(repo);
  return noiseOf(ISSUE, kept.events, ratings);
});

const A = "[tests-prove-it] src/lock.ts:20 — the test could assert the exact message — shows: read it — wants: the whole message";
const B = "[tests-prove-it] src/lock.ts:40 — the test could cover a zero lease — shows: read it — wants: a zero lease test";
const judged = [
  { id: "c1", version: 1 },
  { id: "c2", version: 1 },
];
const start: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["the parser keeps every line", "the label follows the step"] },
  { _tag: "Planned", plan: "the plan" },
  { _tag: "PlanApproved" },
  { _tag: "Built", pr: 12 } as Event,
  { _tag: "ChecksPassed", sha: SHA },
];

describe("rate picks the review to rate", () => {
  it("rates the last review with advice, even after a main move and a later clean review", async () => {
    const noise = await run(
      Effect.gen(function* () {
        yield* append([
          ...start,
          { _tag: "ReviewPassed", sha: SHA, base: BASE, judged, advice: [A] } as Event,
          { _tag: "MainMoved" },
          { _tag: "ChecksPassed", sha: SHA2 },
          { _tag: "ReviewPassed", sha: SHA2, base: BASE, judged } as Event,
        ]);
        yield* rate(t, 1, "noise");
        return yield* noiseNow;
      }),
    );
    expect(noise).toEqual([A]);
  });

  it("a carried review's rating lands on the review it was carried from, not an older one", async () => {
    const noise = await run(
      Effect.gen(function* () {
        yield* append([
          ...start,
          { _tag: "ReviewPassed", sha: SHA, base: BASE, judged, advice: [A] } as Event,
          { _tag: "MainMoved" },
          { _tag: "ChecksPassed", sha: SHA2 },
          { _tag: "ReviewPassed", sha: SHA2, base: BASE, judged, advice: [B] } as Event,
          { _tag: "MainMoved" },
          { _tag: "ChecksPassed", sha: SHA3 },
          { _tag: "ReviewPassed", sha: SHA3, base: BASE, judged, advice: [B], carried: SHA2 } as Event,
        ]);
        yield* rate(t, 1, "noise");
        return yield* noiseNow;
      }),
    );
    expect(noise).toEqual([B]);
  });

  it("a carried review whose original is not kept is refused", async () => {
    const error = await run(
      Effect.gen(function* () {
        yield* append([...start, { _tag: "ReviewPassed", sha: SHA, base: BASE, judged, advice: [A], carried: GONE } as Event]);
        return yield* rate(t, 1, "noise").pipe(Effect.flip);
      }),
    );
    expect((error as { _tag: string })._tag).toBe("StoreError");
    expect(String((error as { why?: string }).why ?? error)).toMatch(/original|copy/i);
  });
});
