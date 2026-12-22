import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import type { Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { type Kept, Store } from "./store.ts";
import { rate, type Target } from "./work.ts";

// Only a review that recorded its base can be carried, so a rating on a carried review never lands on one without it.

const repo: Repo = { owner: "acme", name: "web" };
const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);
const OLD_MAIN = "e".repeat(40);
const NEW_MAIN = "f".repeat(40);

const config = { rounds: 3, ship: { ask: false }, tests: { run: null }, mutation: { on: false }, checks: [] } as unknown as Config;
const target: Target = { repo, issue: 58, root: "/nowhere", config };

type Rated = { readonly at: number; readonly finding: number; readonly as: string };

/** Rates advice 1 as fix on a store holding exactly `events`: how that ended, and the ratings kept. */
const rateOn = async (events: ReadonlyArray<Event>) => {
  const rated: Array<Rated> = [];
  const store = {
    read: () => Effect.succeed({ events } as unknown as Kept),
    rate: (_repo: Repo, r: Rated) =>
      Effect.sync(() => {
        rated.push(r);
      }),
    ratings: () => Effect.succeed(rated),
    lanes: () => Effect.succeed([]),
    history: () => Effect.succeed(events),
  } as unknown as Store["Service"];
  const ended = await Effect.runPromise(
    rate(target, 1, "fix").pipe(
      Effect.match({ onFailure: (e) => (e as { readonly _tag: string })._tag, onSuccess: () => "rated" }),
      Effect.provideService(Store, store),
    ) as Effect.Effect<string, never, never>,
  );
  return { ended, rated };
};

const same = {
  advice: ["[tests-prove-it] src/lock.ts:20 — the test could assert the exact message — shows: read it — wants: the whole message"],
  judged: [{ id: "c1", version: 1 }],
};
const checks: Event = { _tag: "ChecksPassed", sha: SHA };
const withBase: Event = { _tag: "ReviewPassed", sha: SHA, base: OLD_MAIN, ...same };
const withoutBase: Event = { _tag: "ReviewPassed", sha: SHA, ...same };
const carry: Event = { _tag: "ReviewPassed", sha: SHA2, base: NEW_MAIN, carried: SHA, ...same };

describe("a rating on a carried review needs an original with a base", () => {
  it("p6: the only matching earlier review has no base: the rating is refused and none is kept", async () => {
    const { ended, rated } = await rateOn([checks, withoutBase, carry]);
    expect(rated).toEqual([]);
    expect(ended).toBe("StoreError");
  });

  it("p7: an older match with another base and a newer one without: the rating is kept on the older one", async () => {
    const { ended, rated } = await rateOn([checks, withBase, withoutBase, carry]);
    expect(ended).toBe("rated");
    // `at` counts the lane's events from 1.
    expect(rated.map((r) => r.at)).toEqual([2]);
  });
});
