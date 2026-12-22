import { EntryId, Ledger } from "@kalfa/ledger";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { defaults } from "./config.ts";
import type { Event, Rules } from "./lane.ts";
import { overviewOf } from "./overview.ts";
import { usdOf } from "./price.ts";
import { type Kept, type Spend, Store, testLayer } from "./store.ts";
import { report } from "./work.ts";

const A = "a".repeat(40);
const spend = (step: string, usd: number | null, model = "claude:claude-opus-5-5") => ({ step, model, session: null, usd, input: 0, cacheWrite: 0, cacheRead: 0, output: 0 });

describe("overviewOf", () => {
  it("sums outcomes, spend, rounds, stalls, findings by rule and off-model runs", () => {
    const merged: ReadonlyArray<Event> = [
      { _tag: "ReviewFailed", sha: A, findings: ["[bug] a.ts:1 off by one", "c1 not met"] },
      { _tag: "ChecksFailed", sha: A, output: "red" },
      { _tag: "ChecksPassed", sha: A },
      { _tag: "Mutated", sha: A, found: 9, ran: 9, killed: 6, compileErrors: 1, known: 1, survived: [{ mutant: "a.ts:2:1:abcdef", mutator: "X", original: "a", replacement: "b" }] },
      { _tag: "Merged", sha: A },
    ];
    const parked: ReadonlyArray<Event> = [{ _tag: "Stuck", reason: "fixing has stalled: …" }];
    const overview = overviewOf(
      [
        { repo: "o/r", issue: 1, events: merged, spends: [spend("Plan", 0.2), spend("Build", 0.8, "claude-opus-5-5")] },
        { repo: "o/r", issue: 2, events: parked, spends: [spend("Triage", 0.004, "claude:claude-sonnet-5-5")] },
        { repo: "o/r", issue: 3, events: [{ _tag: "NotActionable", reason: "dup" }], spends: [] },
      ],
      new Map([["o/r", [{ issue: 1, at: 1, finding: 1, rule: "bug", as: "fix" as const }]]]),
      { Triage: "claude:claude-haiku-5-5", Plan: "claude:claude-opus-5-5", Build: "claude:claude-opus-5-5" },
    );
    expect(overview.totals).toMatchObject({ lanes: 3, merged: 1, parked: 1, closed: 1, usd: 1, usdPerMerged: 1, fixRounds: 2, stalls: 1, mutants: 2 });
    expect(overview.rules).toEqual([{ repo: "o/r", rule: "bug", found: 1, fix: 1, noise: 0, open: 0, mode: "advise" }]);
    expect(overview.offModel).toEqual([{ step: "Triage", model: "claude:claude-sonnet-5-5", runs: 1 }]);
  });
});

const repo = { owner: "acme", name: "shop" };
/** What the lanes below ran under. The report runs with 20 rounds, tests first and mutation, so its own settings never explain them. */
const ran = (rounds: number): Rules => ({ rounds, askBeforeShip: false, testsFirst: false, mutation: false });
const later = { ...defaults, rounds: 20, tests: { ...defaults.tests, run: ["vitest", "run"] }, mutation: { ...defaults.mutation, on: true } };

const record = (issue: number, events: ReadonlyArray<Event>, rounds: number, spends: ReadonlyArray<Spend> = []) =>
  Effect.gen(function* () {
    const store = yield* Store;
    let kept: Kept = yield* store.read(repo, issue, ran(rounds));
    for (const event of events) kept = yield* store.append(repo, issue, kept, event, ran(rounds));
    for (const s of spends) yield* store.spend(repo, issue, s);
  });

/** Events straight on the ledger, with no settings beside them and in an order no settings allow. */
const seedBroken = (issue: number, events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    for (const [i, { _tag, ...body }] of events.entries())
      yield* ledger.append(`lane/acme/shop/${issue}`, EntryId.make(`${i + 1}-${_tag}`), { type: _tag, body });
  });

/** What `cirak report` shows once `setup` is on a memory ledger, with the lanes by issue. */
const shown = async (setup: Effect.Effect<unknown, unknown, Store | Ledger>) => {
  const ledger = MemoryLedger.layer();
  const got = await Effect.runPromise(
    setup.pipe(Effect.andThen(report(later)), Effect.provide(Layer.merge(ledger, testLayer.pipe(Layer.provide(ledger))))),
  );
  return { ...got, lane: (issue: number) => got.lanes.find((l) => l.lane === `acme/shop#${issue}`) };
};

const toChecks: ReadonlyArray<Event> = [{ _tag: "Triaged", doneWhen: ["the total is right"] }, { _tag: "Planned", plan: "Add it up" }, { _tag: "PlanApproved" }, { _tag: "Built" }];
const red: Event = { _tag: "ChecksFailed", sha: A, output: "red" };
const green: Event = { _tag: "ChecksPassed", sha: A };
const fixed: Event = { _tag: "Fixed" };
const stalls: ReadonlyArray<Event> = [...toChecks, red, fixed, red, fixed, red];
const closed: Event = { _tag: "ClosedByOwner", why: "too much code" };

describe("runs with no price", () => {
  it("p1: gives the known sum and the number of runs with no price, in the totals and on each lane", async () => {
    const got = await shown(
      Effect.all([
        record(1, toChecks, 1, [spend("Plan", 0.5), spend("Build", null, "codex:gpt"), spend("Fix", null, "codex:gpt")]),
        record(2, toChecks, 1, [spend("Plan", 0.25), spend("Build", 0), spend("Fix", null)]),
        record(3, toChecks, 1, [spend("Plan", 0)]),
      ]),
    );
    expect(got.totals).toMatchObject({ usd: 0.75, unpriced: 3 });
    expect(got.lane(1)).toMatchObject({ usd: 0.5, unpriced: 2 });
    expect(got.lane(2)).toMatchObject({ usd: 0.25, unpriced: 1 });
    expect(got.lane(3)).toMatchObject({ usd: 0, unpriced: 0 });
  });

  it.each([
    ["claude-opus-5-6", { input: 4, output: 20, write5m: 5, write1h: 8, read: 0.2 }],
    ["claude-sonnet-5-6", { input: 2, output: 10, write5m: 2.5, write1h: 4, read: 0.1 }],
  ])("p2: prices each kind of token on %s", (model, list) => {
    const none = { input: 0, output: 0, write5m: 0, write1h: 0, read: 0 };
    for (const [kind, usd] of Object.entries(list)) expect(usdOf(model, { ...none, [kind]: 1_000_000 }), kind).toBeCloseTo(usd, 10);
  });
});

describe("how a lane ended", () => {
  it("p3: shows a lane the owner closed as closed, whether it was moving or parked", async () => {
    const got = await shown(Effect.all([record(1, [...toChecks, closed], 1), record(2, [...toChecks, red, closed], 0), record(3, toChecks, 1)]));
    expect(got.lanes.map((l) => l.outcome).sort()).toEqual(["closed", "closed", "open"]);
    expect(got.lane(3)?.outcome).toBe("open");
    expect(got.totals).toMatchObject({ closed: 2, open: 1, parked: 0 });
  });

  it("p4: shows spent rounds and stalled fixing as parked, each one stall, under the settings the lane ran with", async () => {
    const got = await shown(
      Effect.all([
        record(1, [...toChecks, red], 0),
        record(2, stalls, 10),
        record(3, [...toChecks, { _tag: "MainConflicts", files: ["a.ts"] }], 0),
      ]),
    );
    expect(got.lane(1)).toMatchObject({ outcome: "parked", stalls: 1, parks: [expect.stringMatching(/^rounds spent/)] });
    expect(got.lane(2)).toMatchObject({ outcome: "parked", stalls: 1, parks: [expect.stringMatching(/^fixing has stalled/)] });
    expect(got.lane(3)).toMatchObject({ outcome: "parked", stalls: 1, parks: [expect.stringMatching(/^rounds spent/)] });
    expect(got.totals).toMatchObject({ parked: 3, open: 0, stalls: 3 });
  });

  it("p4: keeps counting a stop after the owner moves the lane on, once per stop", async () => {
    const got = await shown(
      Effect.all([
        record(1, [...toChecks, red, { _tag: "ScopeCut", note: "only the total" }, fixed], 0),
        record(2, [...toChecks, green, { _tag: "ReviewFailed", sha: A, findings: ["c1 not met"] }, { _tag: "TakenAsIs" }], 0),
        record(3, [...toChecks, red, { _tag: "Resumed", recheck: true }, red], 0),
      ]),
    );
    expect(got.lane(1)).toMatchObject({ outcome: "open", stalls: 1 });
    expect(got.lane(2)).toMatchObject({ outcome: "open", stalls: 1 });
    expect(got.lane(3)).toMatchObject({ outcome: "parked", stalls: 2 });
    expect(got.lane(3)?.parks).toHaveLength(2);
  });

  it("p4: counts a stop behind the owner's decision only once the lane parks", async () => {
    const waiting: ReadonlyArray<Event> = [...toChecks, green, { _tag: "ReviewFailed", sha: A, findings: ["c1 not met"], disputes: ["ADR 3 says otherwise"] }];
    const got = await shown(Effect.all([record(1, waiting, 0), record(2, [...waiting, { _tag: "DecisionKept" }], 0)]));
    expect(got.lane(1)).toMatchObject({ outcome: "open", stalls: 0, parks: [] });
    expect(got.lane(2)).toMatchObject({ outcome: "parked", stalls: 1 });
  });

  it("p4: shows other stops as parked, but not as stalls", async () => {
    const got = await shown(
      Effect.all([
        record(1, [...toChecks.slice(0, 3), { _tag: "BuiltNothing", says: "already there" }], 1),
        record(2, [...toChecks.slice(0, 3), { _tag: "Stuck", reason: "far bigger than the plan" }], 1),
      ]),
    );
    expect(got.lane(1)).toMatchObject({ outcome: "parked", stalls: 0, parks: [expect.stringContaining("already there")] });
    expect(got.lane(2)).toMatchObject({ outcome: "parked", stalls: 0, parks: ["far bigger than the plan"] });
  });

  it("p5: still lists a lane that no longer replays, read from its events", async () => {
    const got = await shown(
      Effect.all([seedBroken(1, [{ _tag: "Built" }]), seedBroken(2, [{ _tag: "Built" }, closed]), seedBroken(3, [fixed, { _tag: "Stuck", reason: "main is red" }]), record(4, [...toChecks, red], 0)]),
    );
    expect([1, 2, 3, 4].map((n) => got.lane(n)?.outcome)).toEqual(["open", "closed", "parked", "parked"]);
    expect(got.lane(3)?.parks).toEqual(["main is red"]);
  });
});
