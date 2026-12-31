import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import type { Repo } from "./forge.ts";
import type { Rules } from "./lane.ts";
import { type Spend, Store, testLayer, writeId } from "./store.ts";

const repo: Repo = { owner: "acme", name: "web" };
const other: Repo = { owner: "acme", name: "api" };
const rules: Rules = { rounds: 3, askBeforeShip: false, testsFirst: false, mutation: false };
const run = <A, E>(effect: Effect.Effect<A, E, Store>) =>
  Effect.runPromise(effect.pipe(Effect.provide(testLayer.pipe(Layer.provide(MemoryLedger.layer())))));

describe("store", () => {
  it("keeps a lane's events and folds them back", async () => {
    const lane = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        let kept = yield* store.read(repo, 1, rules);
        kept = yield* store.append(repo, 1, kept, { _tag: "Triaged", doneWhen: ["x"] }, rules);
        yield* store.append(repo, 1, kept, { _tag: "Planned", plan: "p" }, rules);
        yield* store.append(other, 1, yield* store.read(other, 1, rules), { _tag: "Stuck", reason: "r" }, rules);
        return (yield* store.read(repo, 1, rules)).lane;
      }),
    );
    expect(lane).toMatchObject({ _tag: "AwaitPlanOk", plan: "p" });
  });

  it("refuses a second writer that read the same lane", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        const read = yield* store.read(repo, 2, rules);
        yield* store.append(repo, 2, read, { _tag: "Triaged", doneWhen: ["x"] }, rules);
        return yield* store.append(repo, 2, read, { _tag: "NotActionable", reason: "dup" }, rules).pipe(Effect.flip);
      }),
    );
    expect(outcome._tag).toBe("StoreError");
  });

  it("refuses an event the lane does not take, before it reaches the ledger", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        const read = yield* store.read(repo, 3, rules);
        const refused = yield* store.append(repo, 3, read, { _tag: "Built", pr: 4 }, rules).pipe(Effect.flip);
        return { refused, after: (yield* store.read(repo, 3, rules)).events.length };
      }),
    );
    expect(outcome.refused.why).toMatch(/does not take Built/);
    expect(outcome.after).toBe(0);
  });

  it("keeps ratings per repo, oldest first", async () => {
    const kept = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        yield* store.rate(repo, { issue: 1, at: 5, finding: 1, rule: "bug", as: "noise" });
        yield* store.rate(repo, { issue: 1, at: 5, finding: 2, rule: "bug", as: "fix" });
        yield* store.rate(other, { issue: 1, at: 5, finding: 1, rule: "bug", as: "fix" });
        return yield* store.ratings(repo);
      }),
    );
    expect(kept.map((r) => r.as)).toEqual(["noise", "fix"]);
  });

  it("keeps each issue's lease, and takes a new one only at the revision it was read at", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        const before = yield* store.lease(repo, 7);
        yield* store.hold(repo, 7, { holder: "op-a", until: 10, fence: 1 }, before.rev);
        yield* store.hold(repo, 8, { holder: "op-b", until: 10, fence: 1 }, 0);
        const held = yield* store.lease(repo, 7);
        const raced = yield* store.hold(repo, 7, { holder: "op-c", until: 10, fence: 2 }, before.rev).pipe(Effect.flip);
        return { before: before.lease, held: held.lease, raced: raced.why, other: (yield* store.lease(repo, 8)).lease?.holder };
      }),
    );
    expect(seen).toEqual({
      before: null,
      held: { holder: "op-a", until: 10, fence: 1 },
      raced: "another operator took the lane at the same moment",
      other: "op-b",
    });
  });
});

describe("writeId", () => {
  it("keeps a plain key readable, and hashes one the ledger refuses, such as a branch with a slash", () => {
    expect(writeId("done", "merge:7:abc")).toBe("done.merge:7:abc");
    const slashed = writeId("done", "open:huey/cirak-18:abc");
    expect(slashed).toMatch(/^done\.h:[0-9a-f]{64}$/);
    expect(writeId("done", "open:huey/cirak-18:abc")).toBe(slashed);
    expect(writeId("done", "open:huey/cirak-19:abc")).not.toBe(slashed);
  });

  it("keeps a write whose key holds a branch with a slash, once", () =>
    run(
      Effect.gen(function* () {
        const store = yield* Store;
        const row = { kind: "done", key: "open:huey/cirak-18:abc", answer: "30" } as const;
        yield* store.wrote(repo, 18, row);
        yield* store.wrote(repo, 18, row);
        expect(yield* store.writes(repo, 18)).toEqual([row]);
      }),
    ));
});

describe("the price of rows on the ledger", () => {
  const priced = async (rows: ReadonlyArray<Partial<Spend>>) => {
    const read = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        for (const row of rows)
          yield* store.spend(repo, 1, { step: "Plan", model: "m", session: "s", usd: null, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, ...row });
        return yield* store.spent(repo, 1);
      }),
    );
    return read.map((row) => row.usd);
  };

  it("takes the highest total before it off an old resumed row, not a lower one between", async () => {
    expect(await priced([{ usd: 0.5 }, { usd: 0 }, { usd: 0.7 }])).toEqual([0.5, 0, 0.2]);
  });

  it("leaves a row marked as its own price, and one whose session has no earlier known price", async () => {
    expect(await priced([{ usd: 0.2 }, { usd: 0.5, own: true }])).toEqual([0.2, 0.5]);
    expect(await priced([{ usd: null }, { usd: 0.7 }])).toEqual([null, 0.7]);
  });

  it("corrects only within one step and model", async () => {
    expect(await priced([{ usd: 1 }, { usd: 1.2, step: "Review" }, { usd: 1.4, model: "n" }])).toEqual([1, 1.2, 1.4]);
  });
});
