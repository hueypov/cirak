import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { Store, StoreError, testLayer } from "./store.ts";
import { once } from "./writes.ts";

const repo = { owner: "acme", name: "web" };
const run = <A, E>(effect: Effect.Effect<A, E, Store>) =>
  Effect.runPromise(effect.pipe(Effect.provide(testLayer.pipe(Layer.provide(MemoryLedger.layer())))));

/** A write that counts its sends, with the world it would land in. */
const counted = (out: { sent: number; there: number | null }, key = "open:b:1") => ({
  key,
  look: Effect.sync(() => out.there),
  send: Effect.sync(() => {
    out.sent++;
    out.there = 7;
    return 7;
  }),
  encode: String,
  decode: Number,
});

describe("once", () => {
  it("sends a write once, and answers the kept answer when run again", async () => {
    const out = { sent: 0, there: null as number | null };
    const got = await run(
      Effect.gen(function* () {
        const a = yield* once(repo, 1, counted(out), Effect.void);
        const b = yield* once(repo, 1, counted(out), Effect.void);
        return [a, b];
      }),
    );
    expect(got).toEqual([7, 7]);
    expect(out.sent).toBe(1);
  });

  it("after an intent with no answer, looks before it sends", async () => {
    const out = { sent: 0, there: null as number | null };
    const got = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        yield* store.wrote(repo, 1, { kind: "intent", key: "open:b:1" });
        out.there = 7;
        const found = yield* once(repo, 1, counted(out), Effect.void);
        yield* store.wrote(repo, 2, { kind: "intent", key: "open:b:1" });
        out.there = null;
        const sent = yield* once(repo, 2, counted(out), Effect.void);
        return [found, sent];
      }),
    );
    expect(got).toEqual([7, 7]);
    expect(out.sent).toBe(1);
  });

  it("sends nothing once the operator no longer holds the lane", async () => {
    const out = { sent: 0, there: null as number | null };
    const why = await run(once(repo, 1, counted(out), Effect.fail(new StoreError({ why: "lease lost" }))).pipe(Effect.flip));
    expect(why).toBe("lease lost");
    expect(out.sent).toBe(0);
  });
});
