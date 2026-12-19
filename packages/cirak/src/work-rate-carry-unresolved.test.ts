import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Result } from "effect";
import { describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { rate, type Target } from "./work.ts";

// Owner decision, review round 3: when a carried review's original cannot be found, `rate` refuses with a clear
// message and saves nothing. It never saves a rating under the copy's index.

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const SHA = "a".repeat(40);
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

const A = "[tests-prove-it] src/lock.ts:20 — the test could assert the exact message — shows: read it — wants: the whole message";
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

describe("rating a carried review with no original", () => {
  it("rating a carried review whose original is not kept is refused and saves nothing", async () => {
    const { result, saved } = await run(
      Effect.gen(function* () {
        yield* append([...start, { _tag: "ReviewPassed", sha: SHA, base: BASE, judged, advice: [A], carried: GONE } as Event]);
        const result = yield* Effect.result(rate(t, 1, "noise"));
        const store = yield* Store;
        const saved = yield* store.ratings(repo);
        return { result, saved };
      }),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      const why = (result.failure as { why?: string; message?: string }).why ?? (result.failure as { message?: string }).message ?? "";
      expect(why.trim().length).toBeGreaterThan(0);
    }
    expect(saved).toHaveLength(0);
  });
});
