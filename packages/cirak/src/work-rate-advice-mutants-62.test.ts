import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import type { Repo } from "./forge.ts";
import type { Event, Lane } from "./lane.ts";
import { type Kept, Store } from "./store.ts";
import { commentOf, rate, type Target } from "./work.ts";

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);
const SHA3 = "c".repeat(40);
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
const filler = { _tag: "ChecksPassed", sha: SHA } as Event;

type Rated = { at: number; finding: number; as: string };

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
  await Effect.runPromise(rate(t, 1, "noise").pipe(Effect.provideService(Store, store)) as Effect.Effect<unknown, unknown, never>);
  return rated;
};

const passed = (sha: string, base: string, advice: ReadonlyArray<string>, judged?: ReadonlyArray<unknown>, carried?: string) =>
  ({ _tag: "ReviewPassed", sha, base, advice, ...(judged ? { judged } : {}), ...(carried ? { carried } : {}) }) as unknown as Event;

describe("rating the last review (#62 mutants)", () => {
  it("a failed review that is the lane's first event can be rated", async () => {
    const rated = await rateOn([{ _tag: "ReviewFailed", sha: SHA, findings: [adviceA] } as unknown as Event]);
    expect(rated.map((r) => r.at)).toEqual([1]);
  });

  it("a carried review binds to the review at the carried commit, not a later review with the same advice at another commit", async () => {
    const rated = await rateOn([
      filler,
      passed(SHA, BASE, [adviceA], J1),
      passed(SHA2, BASE, [adviceA], J1),
      passed(SHA3, BASE2, [adviceA], J1, SHA),
    ]);
    expect(rated.map((r) => r.at)).toEqual([2]);
  });
});

describe("a passed review's comment with only rateable advice", () => {
  it("lists every advice point under Advice, not blocking, numbered and with no word on rating", () => {
    const lane = { _tag: "Build", round: 0 } as unknown as Lane;
    const text = commentOf(passed(SHA, BASE, [adviceA, adviceB]), lane);
    expect(text).toContain("Advice, not blocking");
    expect(text).toContain(`1. ${adviceA}`);
    expect(text).toContain(`2. ${adviceB}`);
    expect(text).not.toMatch(/is noise|is right/);
  });
});

describe("a failed review's comment shows the numbers rate accepts", () => {
  const lane = { _tag: "Fix", round: 1 } as unknown as Lane;
  const failed = (findings: ReadonlyArray<string>, advice: ReadonlyArray<string>) =>
    ({ _tag: "ReviewFailed", sha: SHA, base: BASE, findings, advice, judged: J1 }) as unknown as Event;

  it("numbers the findings, then the advice after them, with no word on rating", () => {
    const text = commentOf(failed(["the parser drops a line", adviceA], [adviceB]), lane);
    expect(text).toContain(`Review failed at aaaaaaa:\n1. the parser drops a line\n2. ${adviceA}`);
    expect(text).toContain(`3. ${adviceB}`);
    expect(text).not.toMatch(/is noise|is right/);
  });

  it("has no word on rating when nothing is under a rubric check", () => {
    const text = commentOf(failed(["the parser drops a line"], []), lane);
    expect(text).toContain("Review failed at aaaaaaa:\n1. the parser drops a line");
    expect(text).not.toMatch(/is noise/);
  });

  it("a rating of a point under a rubric check is accepted by its number, and one of another point is refused", async () => {
    const events = [failed(["the parser drops a line", adviceA], [adviceB])];
    const store = (rated: Array<Rated>) =>
      ({
        read: () => Effect.succeed({ events } as unknown as Kept),
        rate: (_repo: Repo, r: Rated) => Effect.sync(() => void rated.push(r)),
        ratings: () => Effect.succeed(rated),
        lanes: () => Effect.succeed([]),
        history: () => Effect.succeed(events),
      }) as unknown as Store["Service"];
    const run = (n: number) =>
      Effect.runPromiseExit(rate(t, n, "noise").pipe(Effect.provideService(Store, store([]))) as Effect.Effect<unknown, unknown, never>);
    expect((await run(1))._tag).toBe("Failure");
    expect((await run(2))._tag).toBe("Success");
    expect((await run(3))._tag).toBe("Success");
  });
});
