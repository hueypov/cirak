import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaults, rulesOf } from "./config.ts";
import type { Event } from "./lane.ts";
import { overviewOf } from "./overview.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { report } from "./work.ts";

const A = "a".repeat(40);
const START = Date.UTC(2026, 11, 1, 9, 0, 0);
const MINUTE = 60_000;

// Only the date is faked: the ledger stamps each entry from it, and nothing sleeps.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
});
afterEach(() => {
  vi.useRealTimers();
});

/** Each event, with the minute it was saved at: 5 of planning, 60 until the yes, then 12 to the merge. */
const saved: ReadonlyArray<readonly [number, Event]> = [
  [0, { _tag: "Triaged", doneWhen: ["the total is right"] }],
  [5, { _tag: "Planned", plan: "Add up the basket" }],
  [65, { _tag: "PlanApproved" }],
  [70, { _tag: "Built", pr: 7 }],
  [72, { _tag: "ChecksPassed", sha: A }],
  [75, { _tag: "ReviewPassed", sha: A, judged: [{ id: "c1", version: 1 }] }],
  [77, { _tag: "Merged", sha: A }],
];

it("p10: the report shows 17 minutes worked and 60 waited for a lane whose plan waited an hour on the owner", async () => {
  const overview = overviewOf(
    [{ repo: "acme/shop", issue: 96, events: saved.map(([, event]) => event), spends: [], at: saved.map(([minute]) => START + minute * MINUTE) }],
    new Map(),
    {},
  );
  expect(overview.lanes).toMatchObject([{ lane: "acme/shop#96", workedMinutes: 17, waitedMinutes: 60 }]);

  // The same lane, saved on a ledger at those times and read by `cirak report`.
  const repo = { owner: "acme", name: "shop" };
  const rules = rulesOf(defaults);
  const shown = await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      let kept: Kept = yield* store.read(repo, 96, rules);
      for (const [minute, event] of saved) {
        vi.setSystemTime(START + minute * MINUTE);
        kept = yield* store.append(repo, 96, kept, event, rules);
      }
      return yield* report(defaults);
    }).pipe(Effect.provide(testLayer.pipe(Layer.provide(MemoryLedger.layer())))),
  );
  expect(shown.lanes).toMatchObject([{ lane: "acme/shop#96", workedMinutes: 17, waitedMinutes: 60 }]);
});
