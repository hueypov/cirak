import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Config, rulesOf } from "./config.ts";
import { Forge, ForgeError, type Repo } from "./forge.ts";
import type { Event, EventTag } from "./lane.ts";
import { Lean } from "./lean.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { move, type Next, next, rate, type Target } from "./work.ts";

// GitHub's comments are a record for every reader; the owner's chat says how to rate a review's points (issue #189).
// Every event runs through the real `move`, `next` and `rate`, with a fake GitHub that keeps each comment.

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const PR = 12;
const RULES_PR = 20;
const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);
const MERGED = "c".repeat(40);
const GONE = "d".repeat(40);
const BASE = "e".repeat(40);
const ADA = "ada";

let home = "";
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "cirak-records-"));
  vi.stubEnv("CIRAK_HOME", join(home, "cirak"));
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

type Knobs = { readonly rounds?: number; readonly ask?: boolean; readonly tests?: boolean; readonly mutation?: boolean };
const configOf = ({ rounds = 3, ask = false, tests = false, mutation = false }: Knobs = {}) =>
  ({ rounds, ship: { ask }, tests: { run: tests ? ["true"] : null }, mutation: { on: mutation }, checks: [] }) as unknown as Config;

const SPENT: Knobs = { rounds: 0 };
const T: Knobs = { tests: true };
const M: Knobs = { tests: true, mutation: true };

type Posted = { readonly n: number; readonly body: string };

/** A fake GitHub that keeps each comment. `refusesPr`: it takes no comment on a PR. */
const github = (refusesPr = false) => {
  const posted: Array<Posted> = [];
  const forge = {
    login: () => Effect.succeed(ADA),
    assignees: () => Effect.succeed([ADA]),
    issue: () => Effect.succeed({ title: "The parser", body: "the body", url: `https://github.com/acme/web/issues/${ISSUE}`, open: true, comments: [] }),
    comment: (_: Repo, n: number, body: string) =>
      Effect.suspend(() => {
        if (refusesPr && n !== ISSUE) return Effect.fail(new ForgeError({ operation: "comment", why: "GitHub said 403" }));
        posted.push({ n, body });
        return Effect.succeed({ url: `https://github.com/acme/web/issues/${n}#issuecomment-${1000 + posted.length}` });
      }),
    setLabel: () => Effect.void,
  } as unknown as Forge["Service"];
  return { forge, posted };
};

const noModel = { run: () => Effect.die("no model runs in this test") } as unknown as Lean["Service"];

/** Runs `use` on a fresh ledger whose lane holds `before`. */
const onLane = <A>(
  before: ReadonlyArray<Event>,
  knobs: Knobs,
  forge: Forge["Service"],
  use: (target: Target, kept: Kept) => Effect.Effect<A, unknown, Store | Forge | Lean>,
): Promise<A> => {
  const config = configOf(knobs);
  const target: Target = { repo, issue: ISSUE, root: join(home, "project"), config };
  const rules = rulesOf(config);
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      let kept: Kept = yield* store.read(repo, ISSUE, rules);
      for (const event of before) kept = yield* store.append(repo, ISSUE, kept, event, rules);
      return yield* use(target, kept);
    }).pipe(Effect.provideService(Forge, forge), Effect.provideService(Lean, noModel), Effect.provide(layer)) as Effect.Effect<A, unknown, never>,
  );
};

/** The comments that one event leaves. */
const commentsOf = async (before: ReadonlyArray<Event>, event: Event, knobs: Knobs = {}, refusesPr = false): Promise<ReadonlyArray<Posted>> => {
  const hub = github(refusesPr);
  await onLane(before, knobs, hub.forge, (target, kept) => move(target, kept, event));
  return hub.posted;
};

/** What `cirak next` answers, and then each number that `cirak rate` accepts there. */
const asked = (events: ReadonlyArray<Event>, knobs: Knobs = {}): Promise<{ readonly got: Next; readonly accepted: ReadonlyArray<number> }> =>
  onLane(events, knobs, github().forge, (target) =>
    Effect.gen(function* () {
      const got: Next = yield* next(target);
      const accepted: Array<number> = [];
      for (let n = 1; n <= 14; n++) {
        const tried = yield* rate(target, n, "noise").pipe(Effect.result);
        if (tried._tag === "Success") accepted.push(n);
      }
      return { got, accepted };
    }),
  );

const hintOf = (got: Next): string | undefined => (got.mover === "person" || got.mover === "nobody" ? got.rate : undefined);

/** Each number a text names, once, lowest first. */
const numbersIn = (text: string): ReadonlyArray<number> => [...new Set([...text.matchAll(/\d+/g)].map((m) => Number(m[0])))].sort((a, b) => a - b);

const expectHint = (name: string, got: Next, accepted: ReadonlyArray<number>) => {
  const hint = hintOf(got);
  expect(hint, name).toBeTypeOf("string");
  expect(hint, name).toContain("is noise");
  expect(hint, name).toContain("is right");
  expect(numbersIn(hint!), `${name}: ${hint}`).toEqual(accepted);
};

/** The top-level numbered lines of a comment. A comment may end its last line with ` (fix round <n>)`: that is no part of the point. */
const listIn = (body: string): ReadonlyArray<{ readonly n: number; readonly text: string }> =>
  body.split("\n").flatMap((line) => {
    const m = /^(\d+)\. (.*)$/.exec(line);
    return m ? [{ n: Number(m[1]), text: m[2]!.replace(/ \(fix round \d+\)$/, "") }] : [];
  });

// Points on a done-when line are not rated. Those under a rubric check, in brackets, are.
const ON_LINE = "c1 src/parser.ts:4: the last line is dropped";
const ON_LINE2 = "c2 src/label.ts:9: the label could be shorter";
const CATCH = "[no-silent-catch] src/parser.ts:12: the read error is dropped";
const PROVE = "[tests-prove-it] src/parser.ts:20: no test reads an empty file";
const SMALL = "[smallest-change] src/label.ts:2: the rename is not needed";

const PLAN = "Keep every line in the parser.";
const TEST_FILE = "src/parser-lines.test.ts";
const LATER_TEST = "src/label-step.test.ts";
const REASON = "the builder cannot reach the registry";
const OUTPUT = "parser.ts line 4: two is not three";

const triaged: Event = { _tag: "Triaged", doneWhen: ["the parser keeps every line", "the label follows the step"] };
const planned: Event = { _tag: "Planned", plan: PLAN };
const approved: Event = { _tag: "PlanApproved" };
const checked: Event = { _tag: "ChecksPassed", sha: SHA };
const checked2: Event = { _tag: "ChecksPassed", sha: SHA2 };
const builtOnPr: Event = { _tag: "Built", pr: PR };
const mainMoved: Event = { _tag: "MainMoved" };
const merged: Event = { _tag: "Merged", sha: MERGED };
const mergeAsked: Event = { _tag: "MergeAsked", reasons: ["it changes the CI file"] };
const stuckNow: Event = { _tag: "Stuck", reason: REASON };

const toBuild: ReadonlyArray<Event> = [triaged, planned, approved];
const toCheck: ReadonlyArray<Event> = [...toBuild, builtOnPr];
const toReview: ReadonlyArray<Event> = [...toCheck, checked];
const toReviewNoPr: ReadonlyArray<Event> = [...toBuild, { _tag: "Built" }, checked];
const toShip: ReadonlyArray<Event> = [...toReview, { _tag: "ReviewPassed", sha: SHA }];

const failed = (findings: readonly [string, ...Array<string>], advice: ReadonlyArray<string> = []): Event => ({
  _tag: "ReviewFailed",
  sha: SHA,
  findings,
  ...(advice.length ? { advice } : {}),
});
const passed = (advice: ReadonlyArray<string>): Event => ({ _tag: "ReviewPassed", sha: SHA, base: BASE, advice });
const carried = (advice: ReadonlyArray<string>, from = SHA): Event => ({ _tag: "ReviewPassed", sha: SHA2, base: BASE, advice, carried: from });

const touched = { files: [TEST_FILE], from: SHA } as const;

const RULE_CHANGE = { path: "AGENTS.md", change: "add a rule", why: "the work needs it" };
const landed: Event = { _tag: "ExamLanded", pr: RULES_PR, sha: SHA, files: ["AGENTS.md"] };
const toRulesWriter: ReadonlyArray<Event> = [triaged, { _tag: "Planned", plan: PLAN, exam: [RULE_CHANGE] }, approved];
const toRules: ReadonlyArray<Event> = [...toRulesWriter, landed];
const toRulesOk: ReadonlyArray<Event> = [...toRules, { _tag: "ExamReviewed", sha: SHA, advice: [CATCH] }];
const toRulesMerge: ReadonlyArray<Event> = [...toRulesOk, { _tag: "ExamApproved" }];

const CAUGHT = "src/parser.ts:3:5:a1b2c3";
const CAUGHT2 = "src/parser.ts:7:1:b2c3d4";
const NOISE = "src/parser.ts:9:2:d4e5f6";
const NOISE_WHY = "only the words of a log line differ";
const NEVER = "src/label.ts:5:4:e5f6a1";
const NEVER_WHY = "both give the same text";
const NEVER2 = "src/label.ts:8:3:f6a1b2";
const NEVER2_WHY = "the branch is never reached";
const survivor = (mutant: string) => ({ mutant, mutator: "EqualityOperator", original: "a < b", replacement: "a <= b" });
const mutated: Event = {
  _tag: "Mutated",
  sha: SHA,
  found: 9,
  ran: 9,
  killed: 4,
  compileErrors: 0,
  known: 0,
  survived: [CAUGHT, CAUGHT2, NOISE, NEVER, NEVER2].map(survivor),
};
const toMutants: ReadonlyArray<Event> = [...toReview, mutated];
const cannot = [
  { mutant: NEVER, why: NEVER_WHY },
  { mutant: NEVER2, why: NEVER2_WHY },
];
const onlyCannot: Event = { _tag: "MutantsAnswered", sha: SHA, files: [], killed: [], cannot, noise: [] };

const reviews: ReadonlyArray<{ readonly name: string; readonly event: Event; readonly points: ReadonlyArray<string> }> = [
  { name: "a failed review", event: failed([ON_LINE, CATCH], [PROVE, ON_LINE2, SMALL]), points: [ON_LINE, CATCH, PROVE, ON_LINE2, SMALL] },
  { name: "a failed review with only rubric points", event: failed([CATCH], [PROVE]), points: [CATCH, PROVE] },
  { name: "a passed review", event: passed([ON_LINE2, PROVE, SMALL]), points: [ON_LINE2, PROVE, SMALL] },
  { name: "a passed review with only rubric points", event: passed([PROVE, SMALL]), points: [PROVE, SMALL] },
];
const places = [
  { name: "with a PR", before: toReview, refusesPr: false, fullOn: PR },
  { name: "with no PR", before: toReviewNoPr, refusesPr: false, fullOn: ISSUE },
  { name: "with the PR comment refused", before: toReview, refusesPr: true, fullOn: ISSUE },
] as const;

describe("the rating hint", () => {
  it("p1: no review comment says how to rate, and the full one numbers its findings and then its advice", async () => {
    for (const { name, event, points } of reviews) {
      for (const place of places) {
        const label = `${name}, ${place.name}`;
        const posted = await commentsOf(place.before, event, {}, place.refusesPr);
        const full = posted.find((p) => p.n === place.fullOn);
        expect(full, label).toBeDefined();
        expect(listIn(full!.body), label).toEqual(points.map((text, i) => ({ n: i + 1, text })));
        for (const { body } of posted) {
          expect(body, label).not.toMatch(/\bis noise\b/i);
          expect(body, label).not.toMatch(/\bis right\b/i);
          expect(body, label).not.toMatch(/\brate\b/i);
        }
      }
    }
  });

  it("p2: a waiting lane's answer names exactly the numbers `cirak rate` accepts", async () => {
    const first = await asked([...toReview, failed([ON_LINE, CATCH], [PROVE])], SPENT);
    expect(first.got.mover).toBe("person");
    expect(first.accepted).toEqual([2, 3]);
    expectHint("a failed review with the rounds spent", first.got, [2, 3]);

    // Every mix of two findings and two advice points, but the one with none under a check.
    for (let mask = 1; mask < 16; mask++) {
      const point = (i: number) => (mask & (1 << i) ? `[no-silent-catch] src/file.ts: point ${"abcd"[i]}` : `c1 src/file.ts: point ${"abcd"[i]}`);
      const { got, accepted } = await asked([...toReview, failed([point(0), point(1)], [point(2), point(3)])], SPENT);
      expect(accepted).toEqual([1, 2, 3, 4].filter((n) => mask & (1 << (n - 1))));
      expectHint(`mix ${mask}`, got, accepted);
    }

    const long = Array.from({ length: 12 }, (_, i) => (i === 1 || i >= 9 ? `[tests-prove-it] src/file.ts: point ${i}` : `c1 src/file.ts: point ${i}`));
    const waits: ReadonlyArray<{ readonly name: string; readonly events: ReadonlyArray<Event>; readonly knobs?: Knobs; readonly accepts: ReadonlyArray<number> }> = [
      { name: "a failed review with no PR", events: [...toReviewNoPr, failed([CATCH, ON_LINE], [ON_LINE2, SMALL])], knobs: SPENT, accepts: [1, 4] },
      { name: "a merge the repo asks about", events: [...toReview, passed([ON_LINE2, PROVE])], knobs: { ask: true }, accepts: [2] },
      { name: "a long list", events: [...toReview, passed(long)], knobs: { ask: true }, accepts: [2, 10, 11, 12] },
      { name: "a questioned decision", events: [...toReview, { ...failed([ON_LINE, CATCH], [PROVE]), disputes: ["a queue was chosen"] } as Event], accepts: [2, 3] },
      { name: "a stop during the fix", events: [...toReview, failed([ON_LINE, CATCH]), stuckNow], accepts: [2] },
      { name: "a fix that changed the writer's tests", events: [...toReview, failed([ON_LINE, CATCH]), { _tag: "Fixed", touched }], accepts: [2] },
      { name: "a merge that needs a yes, on a carried review", events: [...toReview, passed([ON_LINE2, PROVE]), mainMoved, checked2, carried([ON_LINE2, PROVE]), mergeAsked], accepts: [2] },
    ];
    for (const { name, events, knobs, accepts } of waits) {
      const { got, accepted } = await asked(events, knobs);
      expect(got.mover, name).toBe("person");
      expect(accepted, name).toEqual(accepts);
      expectHint(name, got, accepts);
    }
  }, 30_000);

  it("p3: a merged lane's answer has the hint beside its result, for an original and for a carried review", async () => {
    const ends: ReadonlyArray<{ readonly name: string; readonly events: ReadonlyArray<Event>; readonly accepts: ReadonlyArray<number> }> = [
      { name: "a passed review with advice", events: [...toReview, passed([ON_LINE2, PROVE]), merged], accepts: [2] },
      { name: "a carried review", events: [...toReview, passed([PROVE, ON_LINE2, SMALL]), mainMoved, checked2, carried([PROVE, ON_LINE2, SMALL]), merged], accepts: [1, 3] },
      {
        name: "a failed review, then a clean one",
        events: [...toReview, failed([ON_LINE, CATCH], [PROVE]), { _tag: "Fixed" }, checked2, { _tag: "ReviewPassed", sha: SHA2 }, merged],
        accepts: [2, 3],
      },
    ];
    for (const { name, events, accepts } of ends) {
      const { got, accepted } = await asked(events);
      expect(got, name).toMatchObject({ mover: "nobody", step: "Done", result: expect.stringContaining(`#${PR}`) });
      expect(accepted, name).toEqual(accepts);
      expectHint(name, got, accepts);
    }
  });

  it("p4: a lane with no point that `cirak rate` accepts gets no hint, waiting or ended", async () => {
    const lanes: ReadonlyArray<{ readonly name: string; readonly events: ReadonlyArray<Event>; readonly knobs?: Knobs }> = [
      { name: "a plan, before any review", events: [triaged, planned] },
      { name: "a stop before any review", events: [...toBuild, stuckNow] },
      { name: "a failed review on done-when lines only", events: [...toReview, failed([ON_LINE], [ON_LINE2])], knobs: SPENT },
      { name: "a passed review with no advice", events: toShip, knobs: { ask: true } },
      { name: "a passed review of the rule changes", events: toRulesOk },
      { name: "a carried review whose original is gone", events: [...toReview, passed([PROVE]), mainMoved, checked2, carried([PROVE], GONE), mergeAsked] },
      { name: "merged with no advice", events: [...toShip, merged] },
      { name: "merged with advice on a done-when line", events: [...toReview, passed([ON_LINE2]), merged] },
      { name: "merged on a carried review whose original is gone", events: [...toReview, passed([PROVE]), mainMoved, checked2, carried([PROVE], GONE), merged] },
      { name: "closed before any review", events: [...toBuild, { _tag: "ClosedByOwner", why: "not needed" }] },
    ];
    for (const { name, events, knobs } of lanes) {
      const { got, accepted } = await asked(events, knobs);
      expect(["person", "nobody"], name).toContain(got.mover);
      expect(accepted, name).toEqual([]);
      expect(got, name).not.toHaveProperty("rate");
      expect(JSON.stringify(got), name).not.toMatch(/is noise|is right/);
    }
  });

  it("p5: `cirak rate` takes the number the comment shows beside a point, and counts it for that point's rule", async () => {
    const rules = [
      [CATCH, "no-silent-catch", "noise"],
      [PROVE, "tests-prove-it", "fix"],
      [SMALL, "smallest-change", "noise"],
    ] as const;
    for (const { name, event, points } of reviews) {
      for (const place of places) {
        // A passed review with a PR is also rated after it was carried to a new head.
        const carries = event._tag === "ReviewPassed" && place.before === toReview ? [false, true] : [false];
        for (const carry of carries) {
          const label = `${name}, ${place.name}, carried: ${carry}`;
          const hub = github(place.refusesPr);
          await onLane(place.before, {}, hub.forge, (target, kept) =>
            Effect.gen(function* () {
              let now = yield* move(target, kept, event);
              if (carry) for (const later of [mainMoved, checked2, carried(points)]) now = yield* move(target, now, later);
              for (const [text, rule, as] of rules) {
                if (!points.includes(text)) continue;
                const shown = [...new Set(hub.posted.flatMap(({ body }) => listIn(body).filter((l) => l.text === text)).map((l) => l.n))];
                expect(shown, `${label}: ${text}`).toHaveLength(1);
                const got = yield* rate(target, shown[0]!, as);
                expect(got.rule, label).toBe(rule);
                expect({ fix: got.fix, noise: got.noise }, label).toEqual({ fix: as === "fix" ? 1 : 0, noise: as === "noise" ? 1 : 0 });
              }
            }),
          );
        }
      }
    }
  });
});

type Shot = { readonly before: ReadonlyArray<Event>; readonly event: Event; readonly knobs?: Knobs };

const property = (id: string, task?: number) => ({
  id,
  when: "a file ends",
  result: "its last line is kept",
  why: "text is lost",
  behavior: "new" as const,
  code: [],
  ...(task === undefined ? {} : { task }),
});
const toTests: ReadonlyArray<Event> = [triaged, { _tag: "Planned", plan: PLAN, properties: [property("p1")] }, approved];
const surprised: Event = {
  _tag: "TestsWritten",
  sha: SHA2,
  files: [TEST_FILE],
  checked: [{ property: "p1", result: "green" }],
  found: [{ property: "p1", for: "already_passes", why: "it ran green" }],
};
const written: Event = { _tag: "TestsWritten", sha: SHA2, files: [TEST_FILE], checked: [{ property: "p1", result: "red" }] };
const toSplitTests: ReadonlyArray<Event> = [
  triaged,
  {
    _tag: "Planned",
    plan: PLAN,
    properties: [property("p1", 1), property("p2", 2)],
    tasks: [
      { title: "Write the parser", criteria: ["c1"], files: ["src/parser.ts"] },
      { title: "Write the label", criteria: ["c2"], files: ["src/label.ts"] },
    ],
  },
  approved,
];
const writtenSplit: Event = {
  _tag: "TestsWritten",
  sha: SHA2,
  files: [TEST_FILE, LATER_TEST],
  checked: [
    { property: "p1", result: "red" },
    { property: "p2", result: "red" },
  ],
  held: { from: SHA, tasks: [{ task: 2, files: [LATER_TEST] }] },
};
const toGive: ReadonlyArray<Event> = [...toSplitTests, writtenSplit, { _tag: "TaskBuilt" }, checked, { _tag: "ReviewPassed", sha: SHA }];
const disputed: Event = { ...failed([ON_LINE, CATCH], [PROVE]), disputes: ["a queue was chosen"] } as Event;
const toTouched: ReadonlyArray<Event> = [...toBuild, { _tag: "Built", touched }];
const toStop: ReadonlyArray<Event> = [...toReview, failed([ON_LINE, CATCH], [PROVE])];
const closedKept: Event = { _tag: "ClosedByOwner", why: "not now", keepIssue: true };

/** Each kind of event, on a lane that takes it. A new kind does not compile until it is here. */
const everyEvent: Record<EventTag, ReadonlyArray<Shot>> = {
  Triaged: [{ before: [], event: triaged }],
  NotActionable: [{ before: [], event: { _tag: "NotActionable", reason: "it is done already" } }],
  Asked: [{ before: [], event: { _tag: "Asked", question: "Once a day?", options: ["yes", "no"] } }],
  Answered: [{ before: [{ _tag: "Asked", question: "Once a day?" }], event: { _tag: "Answered", answer: "yes, once" } }],
  Planned: [{ before: [triaged], event: { _tag: "Planned", plan: PLAN, files: ["src/parser.ts"] } }],
  PlanApproved: [
    { before: [triaged, planned], event: { _tag: "PlanApproved", size: "small" } },
    { before: toTests.slice(0, 2), event: approved, knobs: T },
  ],
  ExamLanded: [{ before: toRulesWriter, event: landed }],
  ExamReviewed: [{ before: toRules, event: { _tag: "ExamReviewed", sha: SHA, advice: [CATCH] } }],
  ExamApproved: [{ before: toRulesOk, event: { _tag: "ExamApproved" } }],
  ExamRedo: [
    { before: toRules, event: { _tag: "ExamRedo", note: `a review of the rule changes found:\n- ${CATCH}`, findings: [CATCH], advice: [PROVE] } },
    { before: toRulesOk, event: { _tag: "ExamRedo", note: "make the rule shorter", owner: true } },
  ],
  ExamCut: [
    { before: toRulesOk, event: { _tag: "ExamCut", note: "no new rule now", drop: ["AGENTS.md"] } },
    {
      before: [triaged, { _tag: "Planned", plan: PLAN, exam: [RULE_CHANGE, { ...RULE_CHANGE, path: "CONTRIBUTING.md" }] }, approved, landed, { _tag: "ExamReviewed", sha: SHA }],
      event: { _tag: "ExamCut", note: "one rule is enough", drop: ["AGENTS.md"] },
    },
  ],
  ExamCaughtUp: [{ before: toRulesMerge, event: { _tag: "ExamCaughtUp", sha: SHA2 } }],
  ExamMerged: [{ before: toRulesMerge, event: { _tag: "ExamMerged", sha: SHA2 } }],
  TestsWritten: [
    { before: toTests, event: written, knobs: T },
    { before: toTests, event: surprised, knobs: T },
    { before: toSplitTests, event: writtenSplit, knobs: T },
    { before: toStop, event: written, knobs: T },
  ],
  TestsGiven: [
    { before: toGive, event: { _tag: "TestsGiven", sha: SHA2, files: [LATER_TEST] }, knobs: T },
    { before: toGive, event: { _tag: "TestsGiven", sha: SHA2, files: [], kept: [LATER_TEST] }, knobs: T },
  ],
  TestsOk: [
    { before: [...toTests, surprised], event: { _tag: "TestsOk" }, knobs: T },
    { before: [...toStop, surprised], event: { _tag: "TestsOk" }, knobs: T },
  ],
  TestsRedo: [{ before: [...toTests, surprised], event: { _tag: "TestsRedo", note: "read an empty file too" }, knobs: T }],
  TestsBroke: [{ before: toTests, event: { _tag: "TestsBroke", sha: SHA2, files: [TEST_FILE], output: OUTPUT }, knobs: T }],
  Mutated: [
    { before: toReview, event: mutated, knobs: M },
    { before: toReview, event: { ...mutated, known: 2, survived: [] } as Event, knobs: M },
  ],
  MutantsAnswered: [
    { before: toMutants, event: { _tag: "MutantsAnswered", sha: SHA2, files: [TEST_FILE], killed: [CAUGHT], cannot: [], noise: [{ mutant: NOISE, why: NOISE_WHY }] }, knobs: M },
    { before: toMutants, event: { _tag: "MutantsAnswered", sha: SHA2, files: [TEST_FILE], killed: [CAUGHT], cannot, noise: [{ mutant: NOISE, why: NOISE_WHY }] }, knobs: M },
    { before: toMutants, event: onlyCannot, knobs: M },
  ],
  MutantsMissed: [{ before: toMutants, event: { _tag: "MutantsMissed", mutants: [CAUGHT] }, knobs: M }],
  MutantsLive: [{ before: [...toMutants, onlyCannot], event: { _tag: "MutantsLive" }, knobs: M }],
  MutantsRedo: [{ before: [...toMutants, onlyCannot], event: { _tag: "MutantsRedo", note: "read the label twice" }, knobs: M }],
  PlanChangesAsked: [{ before: [triaged, planned], event: { _tag: "PlanChangesAsked", note: "split it" } }],
  TaskBuilt: [
    { before: [...toSplitTests, writtenSplit], event: { _tag: "TaskBuilt", deviations: ["used a map"] }, knobs: T },
    { before: [...toSplitTests, writtenSplit], event: { _tag: "TaskBuilt", touched }, knobs: T },
  ],
  Built: [
    { before: toBuild, event: { _tag: "Built", notes: ["the encoding was unclear"] } },
    { before: toBuild, event: builtOnPr },
    { before: toBuild, event: { _tag: "Built", touched } },
  ],
  Published: [{ before: [...toReviewNoPr, { _tag: "ReviewPassed", sha: SHA }], event: { _tag: "Published", pr: PR } }],
  CaughtUp: [{ before: toCheck, event: { _tag: "CaughtUp", sha: SHA2 } }],
  MainConflicts: [{ before: toCheck, event: { _tag: "MainConflicts", files: ["src/parser.ts"] } }],
  MainMoved: [{ before: toShip, event: mainMoved }],
  BaseMoved: [
    { before: toShip, event: { _tag: "BaseMoved", from: "cirak-7", pr: 9, held: SHA } },
    { before: toBuild, event: { _tag: "BaseMoved", from: "cirak-7", pr: 9, held: SHA } },
  ],
  ChecksPassed: [{ before: toCheck, event: { _tag: "ChecksPassed", sha: SHA, retried: ["unit"] } }],
  ChecksFailed: [
    { before: toCheck, event: { _tag: "ChecksFailed", sha: SHA, output: OUTPUT, retried: ["unit"] } },
    { before: toCheck, event: { _tag: "ChecksFailed", sha: SHA, output: OUTPUT }, knobs: SPENT },
  ],
  CiFailed: [{ before: toShip, event: { _tag: "CiFailed", sha: SHA, output: OUTPUT } }],
  ReviewPassed: [
    ...[toReview, toReviewNoPr].map((before): Shot => ({ before, event: { ...passed([ON_LINE2, PROVE]), skipped: ["the Windows paths"], gaps: ["the encoding"] } as Event })),
    { before: [...toReview, passed([PROVE]), mainMoved, checked2], event: carried([PROVE]) },
  ],
  ReviewFailed: [
    ...[toReview, toReviewNoPr].map((before): Shot => ({ before, event: { ...failed([ON_LINE, CATCH], [PROVE]), skipped: ["the Windows paths"], gaps: ["the encoding"] } as Event })),
    { before: toReview, event: disputed },
    { before: toReview, event: failed([ON_LINE, CATCH], [PROVE]), knobs: SPENT },
  ],
  DecisionKept: [{ before: [...toReview, disputed], event: { _tag: "DecisionKept" } }],
  DecisionChanged: [{ before: [...toReview, disputed], event: { _tag: "DecisionChanged", note: "no queue" } }],
  Fixed: [
    { before: toStop, event: { _tag: "Fixed", summary: "kept the last line", deviations: ["used a map"] } },
    { before: toStop, event: { _tag: "Fixed", touched } },
  ],
  TouchedOk: [{ before: toTouched, event: { _tag: "TouchedOk" } }],
  TouchedRedo: [{ before: toTouched, event: { _tag: "TouchedRedo", note: "fix the parser" } }],
  FilesPutBack: [{ before: [...toTouched, { _tag: "TouchedRedo", note: "fix the parser" }], event: { _tag: "FilesPutBack", sha: SHA2 } }],
  HeadMoved: [{ before: toShip, event: { _tag: "HeadMoved", sha: SHA2 } }],
  RecordNamed: [{ before: toShip, event: { _tag: "RecordNamed", from: SHA, sha: SHA2 } }],
  MergeAsked: [{ before: toShip, event: mergeAsked }],
  ShipApproved: [{ before: [...toShip, mergeAsked], event: { _tag: "ShipApproved" } }],
  Merged: [{ before: toShip, event: merged }],
  Stuck: [{ before: toBuild, event: stuckNow }],
  BuiltNothing: [{ before: toBuild, event: { _tag: "BuiltNothing", says: "it is all there" } }],
  WentOn: [{ before: [...toBuild, { _tag: "BuiltNothing", says: "it is all there" }], event: { _tag: "WentOn" } }],
  Resumed: [{ before: [...toBuild, stuckNow], event: { _tag: "Resumed" } }],
  TakenAsIs: [{ before: toStop, event: { _tag: "TakenAsIs" }, knobs: SPENT }],
  ScopeCut: [{ before: toStop, event: { _tag: "ScopeCut", note: "leave the label out", drop: ["c2"] }, knobs: SPENT }],
  ClosedByOwner: [
    { before: toBuild, event: { _tag: "ClosedByOwner", why: "not needed" } },
    { before: toBuild, event: closedKept },
  ],
  Restarted: [{ before: [...toBuild, closedKept], event: { _tag: "Restarted" } }],
  Started: [
    { before: [], event: { _tag: "Started", branch: "cirak-8-2" } },
    { before: [], event: { _tag: "Started", branch: "cirak-8", from: { sha: SHA, pr: 7 } } },
  ],
};

describe("a comment is a record for every reader", () => {
  it("p6: no comment says `you` or `your`, whatever the event", async () => {
    const speaking: Array<string> = [];
    for (const [tag, shots] of Object.entries(everyEvent)) {
      for (const { before, event, knobs } of shots) {
        for (const refusesPr of [false, true]) {
          const posted = await commentsOf(before, event, knobs, refusesPr);
          // The two comments on rule changes are reworded, not dropped.
          if (tag === "ExamLanded" || tag === "ExamCaughtUp") expect(posted, tag).toHaveLength(1);
          for (const { body } of posted) if (/\byou(r|rs|rself)?\b/i.test(body)) speaking.push(`${tag}: ${body}`);
        }
      }
    }
    expect([...new Set(speaking)]).toEqual([]);
  }, 30_000);

  it("p7: an answer with results and uncatchable mutants posts the results alone", async () => {
    const noise = [{ mutant: NOISE, why: NOISE_WHY }];
    const answers = [
      { name: "caught and noise", files: [TEST_FILE, LATER_TEST], killed: [CAUGHT, CAUGHT2], noise },
      { name: "caught only", files: [TEST_FILE], killed: [CAUGHT], noise: [] },
      { name: "noise only", files: [], killed: [], noise },
    ];
    for (const { name, files, killed, noise } of answers) {
      const event: Event = { _tag: "MutantsAnswered", sha: files.length ? SHA2 : SHA, files, killed, cannot, noise };
      const posted = await commentsOf(toMutants, event, M);
      expect(posted.map((p) => p.n), name).toEqual([ISSUE]);
      const body = posted[0]!.body;
      for (const part of [...files, ...killed, ...noise.flatMap((m) => [m.mutant, m.why])]) expect(body, name).toContain(part);
      for (const part of [NEVER, NEVER_WHY, NEVER2, NEVER2_WHY, "?"]) expect(body, name).not.toContain(part);
      expect(body, name).not.toMatch(/let them live/i);
    }
  });

  it("p8: an answer with only uncatchable mutants posts nothing, and `cirak next` asks about each with its reason", async () => {
    const hub = github();
    const got = await onLane(toMutants, M, hub.forge, (target, kept) => move(target, kept, onlyCannot).pipe(Effect.andThen(next(target))));
    expect(hub.posted).toEqual([]);
    if (got.mover !== "person") throw new Error(`the lane waits on ${got.mover}, not on a person`);
    for (const { mutant, why } of cannot) {
      const line = got.ask.split("\n").find((l) => l.includes(mutant));
      expect(line, mutant).toContain(why);
    }
  });
});
