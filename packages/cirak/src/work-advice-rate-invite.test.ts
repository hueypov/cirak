import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Result } from "effect";
import { describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean } from "./lean.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { commentOf, next, rate, type Target } from "./work.ts";

// Owner decision, review round 3: the invite to rate is only for points that can be rated. It is in the answer of
// `cirak next`, for the owner's chat, and names the numbers; the comment lists all advice (issue #189).

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const SHA = "a".repeat(40);
const BASE = "e".repeat(40);
const config = {
  rounds: 3,
  ship: { ask: true },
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
  assignees: () => Effect.succeed(["ada"]),
  issues: no,
  comment: () => Effect.succeed({ url: "https://github.com/acme/web/pull/12#issuecomment-1" }),
  closeIssue: no,
  setLabel: () => Effect.void,
  pr: no,
  login: () => Effect.succeed("ada"),
  reviews: no,
  checkRuns: no,
  merge: no,
} as unknown as Forge["Service"]);

const lean = { run: no } as unknown as Lean["Service"];

const run = <A>(effect: Effect.Effect<A, unknown, Store | Forge | Lean>) =>
  Effect.runPromise(
    effect.pipe(Effect.provideService(Forge, forge), Effect.provideService(Lean, lean), Effect.provide(testLayer.pipe(Layer.provide(MemoryLedger.layer())))) as Effect.Effect<A, unknown, never>,
  );

const append = (events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const rules = rulesOf(config);
    let kept: Kept = yield* store.read(repo, ISSUE, rules);
    for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e, rules);
    return kept;
  });

// Criterion advice has no bracketed rubric check, so `rate` cannot rate it. The check's advice can be rated.
const onLine = "c2 src/lock.ts:10-12 — the test could also cover a lease of zero — shows: read it — wants: a test for a zero lease";
const onCheck = "[tests-prove-it] src/lock.ts:20 — the test could assert the exact message — shows: read it — wants: the whole message";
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

/** The numbers the hint names. */
const offeredOf = (hint: string): ReadonlyArray<number> => [...new Set([...hint.matchAll(/\b\d+\b/g)].map((m) => Number(m[0])))];

describe("after a passed review, next invites only ratings rate accepts", () => {
  it("every advice number next invites to rate stands beside its point in the comment and is accepted by rate, in both orders", async () => {
    for (const advice of [
      [onLine, onCheck],
      [onCheck, onLine],
    ]) {
      const { text, hint, results } = await run(
        Effect.gen(function* () {
          const event = { _tag: "ReviewPassed", sha: SHA, base: BASE, judged, advice } as Event;
          const kept = yield* append([...start, event]);
          const text = commentOf(event, kept.lane);
          const results: Array<{ n: number; ok: boolean }> = [];
          const got = yield* next(t);
          const hint = got.mover === "person" ? (got.rate ?? "") : "";
          for (const n of offeredOf(hint)) results.push({ n, ok: Result.isSuccess(yield* Effect.result(rate(t, n, "noise"))) });
          return { text, hint, results };
        }),
      );
      expect(text, `order ${advice[0] === onLine ? "line first" : "check first"}`).toContain("the test could also cover a lease of zero");
      expect(text).not.toMatch(/is noise|is right/);
      expect(results.map((r) => r.n), hint).toEqual([advice.indexOf(onCheck) + 1]);
      for (const r of results) expect(text).toContain(`${r.n}. ${onCheck}`);
      for (const r of results) expect(r.ok, `item ${r.n} is invited but rate refuses it:\n${hint}`).toBe(true);
    }
  });
});
