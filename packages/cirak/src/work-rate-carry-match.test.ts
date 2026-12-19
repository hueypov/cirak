import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import type { Repo } from "./forge.ts";
import type { Event, Lane } from "./lane.ts";
import { type Kept, Store } from "./store.ts";
import { issueLineOf, rate, type Target } from "./work.ts";

// A rating on a carried review lands on the exact original review event (c7), found by SHA, advice and judged.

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

const adviceA = "[tests-prove-it] src/lock.ts:20 — the test could assert the exact message — shows: read it — wants: the whole message";
const adviceB = "[tests-prove-it] src/label.ts:7 — the test could name the step — shows: read it — wants: the step's name in the assertion";
const J1 = [{ id: "c1", version: 1 }];
const J2 = [
  { id: "c1", version: 1 },
  { id: "c2", version: 1 },
];
const filler = { _tag: "ChecksPassed", sha: SHA } as Event;

type Rated = { at: number; finding: number; as: string };

/** Rates finding 1 as fix on a store holding exactly `events`; returns the ratings kept. */
const rateOn = async (events: ReadonlyArray<Event>): Promise<ReadonlyArray<Rated>> => {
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
  await Effect.runPromise(rate(t, 1, "fix").pipe(Effect.provideService(Store, store)) as Effect.Effect<unknown, unknown, never>);
  return rated;
};

const passed = (sha: string, base: string, advice: ReadonlyArray<string>, judged?: ReadonlyArray<unknown>, carried?: string) =>
  ({ _tag: "ReviewPassed", sha, base, advice, ...(judged ? { judged } : {}), ...(carried ? { carried } : {}) }) as unknown as Event;

describe("a rating on a carried review binds to its exact original", () => {
  it("original and carry both without judged: the rating lands on the original", async () => {
    const rated = await rateOn([filler, passed(SHA, BASE, [adviceA]), passed(SHA2, BASE2, [adviceA], undefined, SHA)]);
    expect(rated.map((r) => r.at)).toEqual([2]);
  });

  it("the original is the lane's first event: the rating still lands on it", async () => {
    const rated = await rateOn([passed(SHA, BASE, [adviceA], J1), passed(SHA2, BASE2, [adviceA], J1, SHA)]);
    expect(rated.map((r) => r.at)).toEqual([1]);
  });

  it("a carry at the same commit (only main moved): the rating lands on the original, not the carry", async () => {
    const rated = await rateOn([filler, passed(SHA, BASE, [adviceA], J1), passed(SHA, BASE2, [adviceA], J1, SHA)]);
    expect(rated.map((r) => r.at)).toEqual([2]);
  });

  it("two reviews at the carried commit differ only in advice: the one with the same advice is picked", async () => {
    const rated = await rateOn([
      filler,
      passed(SHA, BASE, [adviceA], J1),
      passed(SHA, BASE, [adviceB], J1),
      passed(SHA2, BASE2, [adviceA], J1, SHA),
    ]);
    expect(rated.map((r) => r.at)).toEqual([2]);
  });

  it("two reviews at the carried commit differ only in judged: the one with the same judged is picked", async () => {
    const rated = await rateOn([
      filler,
      passed(SHA, BASE, [adviceA], J1),
      passed(SHA, BASE, [adviceA], J2),
      passed(SHA2, BASE2, [adviceA], J1, SHA),
    ]);
    expect(rated.map((r) => r.at)).toEqual([2]);
  });

  it("a lane with no review refuses the rating as a store error, not a crash", async () => {
    const store = {
      read: () => Effect.succeed({ events: [filler] } as unknown as Kept),
      rate: () => Effect.die("must not rate"),
      ratings: () => Effect.succeed([]),
      lanes: () => Effect.succeed([]),
      history: () => Effect.succeed([filler]),
    } as unknown as Store["Service"];
    const error = await Effect.runPromise(
      rate(t, 1, "noise").pipe(Effect.flip, Effect.provideService(Store, store)) as Effect.Effect<unknown, unknown, never>,
    );
    expect((error as { _tag: string })._tag).toBe("StoreError");
  });
});

describe("the issue line of a passed rule-change review", () => {
  it("adds nothing in place of the advice count when there is no advice", () => {
    const waiting = { _tag: "AwaitExamOk", pr: 7 } as unknown as Lane;
    const url = "https://github.com/acme/web/pull/7";
    const withAdvice = issueLineOf({ _tag: "ExamReviewed", sha: SHA, advice: ["x"] } as Event, waiting, 7, url);
    const without = issueLineOf({ _tag: "ExamReviewed", sha: SHA } as Event, waiting, 7, url);
    expect(withAdvice).toContain(": 1 advice");
    expect(without).toBe(withAdvice.replace(": 1 advice", ""));
  });
});
