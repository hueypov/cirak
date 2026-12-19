import { EntryId, Ledger } from "@kalfa/ledger";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import type { Repo } from "./forge.ts";
import type { Event, Rules } from "./lane.ts";
import { Store, testLayer } from "./store.ts";

const repo: Repo = { owner: "acme", name: "web" };
const sha = "b".repeat(40);

/** The repo when the older lane ran: a test command, mutation on, shipping without asking. */
const on: Rules = { rounds: 3, askBeforeShip: false, testsFirst: true, mutation: true };
/** The same repo after `[mutation] on = false`. */
const off: Rules = { ...on, mutation: false };
/** Mutation still off, and the owner now asks before shipping. */
const offAsks: Rules = { ...off, askBeforeShip: true };

/** One memory ledger, shared by the store and by the seeding of older entries. */
const run = <A, E>(effect: Effect.Effect<A, E, Store | Ledger>) => {
  const ledger = MemoryLedger.layer();
  return Effect.runPromise(effect.pipe(Effect.provide(Layer.merge(ledger, testLayer.pipe(Layer.provide(ledger))))));
};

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

const older: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["status reads the lane"] },
  { _tag: "Planned", plan: "keep the lane readable" },
  { _tag: "PlanApproved" },
  { _tag: "Built", pr: 7 },
  { _tag: "ChecksPassed", sha },
  { _tag: "Mutated", sha, found: 3, ran: 3, killed: 3, compileErrors: 0, known: 0, survived: [] },
];

describe("an older lane that goes on after mutation is turned off", () => {
  it("p1: an older lane read with mutation off, continued, and reread under other settings keeps its old prefix and its new event", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        yield* seedOld(64, older);
        const opened = yield* store.read(repo, 64, off);
        const reviewed = yield* store.append(repo, 64, opened, { _tag: "ReviewPassed", sha }, offAsks);
        const rereadOff = yield* store.read(repo, 64, off);
        const rereadOn = yield* store.read(repo, 64, on);
        const rereadOther = yield* store.read(repo, 64, { ...on, rounds: 0 });
        const shipped = yield* store.append(repo, 64, rereadOn, { _tag: "ShipApproved" }, on);
        const lastOff = yield* store.read(repo, 64, off);
        const lastOn = yield* store.read(repo, 64, on);
        const history = yield* store.history(repo, 64);
        return { opened, reviewed, rereadOff, rereadOn, rereadOther, shipped, lastOff, lastOn, history };
      }),
    );
    expect(seen.opened.lane._tag).toBe("Review");
    expect(seen.reviewed.lane._tag).toBe("AwaitShipOk");
    expect(seen.rereadOff.lane).toEqual(seen.reviewed.lane);
    expect(seen.rereadOn.lane).toEqual(seen.reviewed.lane);
    expect(seen.rereadOther.lane).toEqual(seen.reviewed.lane);
    expect(seen.shipped.lane._tag).toBe("Ship");
    expect(seen.lastOff.lane).toEqual(seen.shipped.lane);
    expect(seen.lastOn.lane).toEqual(seen.shipped.lane);
    expect(seen.history).toEqual([...older, { _tag: "ReviewPassed", sha }, { _tag: "ShipApproved" }]);
  });
});
