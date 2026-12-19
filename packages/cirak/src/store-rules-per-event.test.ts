import { EntryId, Ledger } from "@kalfa/ledger";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import type { Repo } from "./forge.ts";
import type { Event, Rules } from "./lane.ts";
import { type Kept, Store, testLayer } from "./store.ts";

const repo: Repo = { owner: "acme", name: "web" };
const sha = "a".repeat(40);

/** A repo with a test command and mutation on, shipping without asking. */
const on: Rules = { rounds: 3, askBeforeShip: false, testsFirst: true, mutation: true };
/** The same repo after `[mutation] on = false`. */
const off: Rules = { ...on, mutation: false };

/** One memory ledger, shared by the store and by tests that seed older entries straight onto it. */
const run = <A, E>(effect: Effect.Effect<A, E, Store | Ledger>) => {
  const ledger = MemoryLedger.layer();
  return Effect.runPromise(effect.pipe(Effect.provide(Layer.merge(ledger, testLayer.pipe(Layer.provide(ledger))))));
};

const triaged: Event = { _tag: "Triaged", doneWhen: ["status reads the lane"] };
const planned: Event = { _tag: "Planned", plan: "keep the lane readable" };
const plannedWithProperties: Event = {
  _tag: "Planned",
  plan: "keep the lane readable",
  properties: [
    {
      id: "p1",
      when: "mutation is turned off",
      result: "the lane reads the same",
      why: "status must not break",
      behavior: "new",
      code: [{ file: "packages/cirak/src/store.ts", name: "make" }],
    },
  ],
};
const approved: Event = { _tag: "PlanApproved" };
const built: Event = { _tag: "Built" };
const checksPassed: Event = { _tag: "ChecksPassed", sha };
const mutated: Event = { _tag: "Mutated", sha, found: 4, ran: 4, killed: 4, compileErrors: 0, known: 0, survived: [] };

/** Appends each event under the rules in force when it is recorded, as `work.ts` does. */
const record = (issue: number, steps: ReadonlyArray<readonly [Event, Rules]>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    let kept: Kept = yield* store.read(repo, issue, steps[0]![1]);
    for (const [event, rules] of steps) kept = yield* store.append(repo, issue, kept, event, rules);
    return kept;
  });

/** Puts events on the lane's stream as a store from before saved rules kept them: tag as type, the rest as body. */
const seedOld = (issue: number, events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    let n = 0;
    for (const event of events) {
      n += 1;
      const { _tag, ...body } = event as { _tag: string };
      yield* ledger.append(`lane/acme/web/${issue}`, EntryId.make(`${n}-${_tag}`), { type: _tag, body: body as never });
    }
  });

describe("a lane read after the repo's settings change", () => {
  it("p1: a lane that finished mutation reads as the same Review lane after mutation is turned off", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        const kept = yield* record(64, [
          [triaged, on],
          [planned, on],
          [approved, on],
          [built, on],
          [checksPassed, on],
          [mutated, on],
        ]);
        const first = yield* store.read(repo, 64, off);
        const second = yield* store.read(repo, 64, off);
        return { recorded: kept.lane, first: first.lane, second: second.lane };
      }),
    );
    expect(seen.recorded._tag).toBe("Review");
    expect(seen.first).toEqual(seen.recorded);
    expect(seen.second).toEqual(seen.recorded);
  });

  it("p2: a lane whose checks passed with mutation off is still at Review when read with mutation on", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        const kept = yield* record(20, [
          [triaged, off],
          [planned, off],
          [approved, off],
          [built, off],
          [checksPassed, off],
        ]);
        return { recorded: kept.lane, reread: (yield* store.read(repo, 20, on)).lane };
      }),
    );
    expect(seen.recorded._tag).toBe("Review");
    expect(seen.reread._tag).toBe("Review");
    expect(seen.reread).toEqual(seen.recorded);
  });

  it("p3: merge approval turned on before review passes keeps the lane awaiting approval when reread with automatic shipping", async () => {
    const asks: Rules = { ...on, askBeforeShip: true };
    const seen = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        const kept = yield* record(30, [
          [triaged, on],
          [planned, on],
          [approved, on],
          [{ _tag: "Built", pr: 7 }, on],
          [checksPassed, on],
          [mutated, on],
          [{ _tag: "ReviewPassed", sha }, asks],
        ]);
        return { recorded: kept.lane, reread: (yield* store.read(repo, 30, on)).lane };
      }),
    );
    expect(seen.recorded._tag).toBe("AwaitShipOk");
    expect(seen.reread._tag).toBe("AwaitShipOk");
    expect(seen.reread).toEqual(seen.recorded);
  });

  it("p4: removing the test command or raising the fix allowance leaves tests-first and parked lanes as they were", async () => {
    const tight: Rules = { ...on, mutation: false, rounds: 1 };
    const seen = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        const tests = yield* record(41, [
          [triaged, on],
          [plannedWithProperties, on],
          [approved, on],
        ]);
        const noTestCommand: Rules = { ...on, testsFirst: false, mutation: false };
        const testsReread = (yield* store.read(repo, 41, noTestCommand)).lane;
        const parked = yield* record(42, [
          [triaged, tight],
          [planned, tight],
          [approved, tight],
          [built, tight],
          [{ _tag: "ChecksFailed", sha, output: "1 failed" }, tight],
          [{ _tag: "Fixed" }, tight],
          [{ _tag: "ChecksFailed", sha, output: "1 failed" }, tight],
        ]);
        const parkedReread = (yield* store.read(repo, 42, { ...tight, rounds: 5 })).lane;
        return { tests: tests.lane, testsReread, parked: parked.lane, parkedReread };
      }),
    );
    expect(seen.tests._tag).toBe("Tests");
    expect(seen.testsReread).toEqual(seen.tests);
    expect(seen.parked._tag).toBe("Parked");
    expect(seen.parkedReread).toEqual(seen.parked);
  });

  it("p5: an older lane without saved rules that finished mutation reads as the same Review lane with mutation off as with it on", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        yield* seedOld(50, [triaged, planned, approved, built, checksPassed, mutated]);
        const withOff = (yield* store.read(repo, 50, off)).lane;
        const withOn = (yield* store.read(repo, 50, on)).lane;
        return { withOff, withOn };
      }),
    );
    expect(seen.withOn._tag).toBe("Review");
    expect(seen.withOff).toEqual(seen.withOn);
  });

  it("p6: a lane's history is exactly the events recorded, in order, across a settings change", async () => {
    const events: ReadonlyArray<Event> = [triaged, planned, approved, built, checksPassed, mutated];
    const history = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        yield* record(60, [
          [triaged, off],
          [planned, off],
          [approved, off],
          [built, on],
          [checksPassed, on],
          [mutated, on],
        ]);
        return yield* store.history(repo, 60);
      }),
    );
    expect(history).toEqual(events);
  });

  it("p7: an older lane whose first event is a build result fails to read with a fold error", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        yield* seedOld(70, [built]);
        return yield* store.read(repo, 70, on).pipe(Effect.flip);
      }),
    );
    expect(outcome._tag).toBe("StoreError");
    expect(outcome.why).toMatch(/does not fold/);
    expect(outcome.why).toMatch(/Built/);
  });
});
