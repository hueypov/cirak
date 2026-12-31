import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { describe, expect, it } from "vitest";
import { type Config, rulesOf } from "./config.ts";
import { Forge, ForgeError, type Repo } from "./forge.ts";
import { type Event, type Lane, personEvents, type Step } from "./lane.ts";
import { Lean } from "./lean.ts";
import { plannedFilesIn } from "./overlap.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { move, next, start, type Target } from "./work.ts";

// The owner is asked only in their chat (issue #184). GitHub gets records: the plan, results, the PR. Every event that
// leaves a lane waiting on its owner runs through the real `move`, with a fake GitHub that keeps comments and labels.

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const PR = 12;
const RULES_PR = 20;
const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);
const ADA = "ada";
const BORA = "bora";
const CEM = "cem";

type Knobs = { readonly rounds?: number; readonly ask?: boolean; readonly tests?: boolean; readonly mutation?: boolean };
const configOf = ({ rounds = 3, ask = false, tests = false, mutation = false }: Knobs = {}) =>
  ({ rounds, ship: { ask }, tests: { run: tests ? ["true"] : null }, mutation: { on: mutation }, checks: [] }) as unknown as Config;

type Posted = { readonly n: number; readonly body: string; readonly url: string };
type Labelled = { readonly n: number; readonly label: string };

/** A fake GitHub that keeps each comment and label. `refusesPr`: it takes no comment on a PR. */
const github = (over: Record<string, unknown> = {}, assigned: ReadonlyArray<string> = [ADA], refusesPr = false) => {
  const posted: Array<Posted> = [];
  const labels: Array<Labelled> = [];
  const forge = {
    login: () => Effect.succeed(ADA),
    assignees: () => Effect.succeed(assigned),
    comment: (_: Repo, n: number, body: string) =>
      Effect.suspend(() => {
        if (refusesPr && n !== ISSUE) return Effect.fail(new ForgeError({ operation: "comment", why: "GitHub said 403" }));
        const url = `https://github.com/acme/web/issues/${n}#issuecomment-${1001 + posted.length}`;
        posted.push({ n, body, url });
        return Effect.succeed({ url });
      }),
    setLabel: (_: Repo, n: number, label: string) => Effect.sync(() => void labels.push({ n, label })),
    ...over,
  } as unknown as Forge["Service"];
  return { forge, posted, labels };
};

const noModel = { run: () => Effect.die("no model runs in this test") } as unknown as Lean["Service"];

/** Runs `use` on a fresh ledger whose lane holds `before`. */
const onLane = <A>(
  before: ReadonlyArray<Event>,
  config: Config,
  forge: Forge["Service"],
  use: (target: Target, kept: Kept) => Effect.Effect<A, unknown, Store | Forge | Lean>,
): Promise<A> => {
  const target: Target = { repo, issue: ISSUE, root: "/nowhere", config };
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

/** One event on a lane. */
type Case = {
  readonly name: string;
  readonly step: Step;
  readonly config?: Knobs;
  readonly before: ReadonlyArray<Event>;
  readonly event: Event;
  /** What the comments on each number must hold. Missing: nothing may be posted. */
  readonly holds?: ReadonlyArray<readonly [number, ReadonlyArray<string | RegExp>]>;
  /** This event's own question or stop reason, which no comment may hold. */
  readonly without?: ReadonlyArray<string>;
};

const moved = async (c: Case, assigned?: ReadonlyArray<string>, refusesPr = false) => {
  const hub = github({}, assigned, refusesPr);
  const lane: Lane = await onLane(c.before, configOf(c.config), hub.forge, (target, kept) => move(target, kept, c.event).pipe(Effect.map((after) => after.lane)));
  expect(lane._tag, `the fixture of: ${c.name}`).toBe(c.step);
  return { posted: hub.posted, labels: hub.labels };
};

const textOn = (posted: ReadonlyArray<Posted>, n: number) =>
  posted
    .filter((p) => p.n === n)
    .map((p) => p.body)
    .join("\n");

const PLAN = "Keep every line in the parser.";
const PLAN_FILES = ["src/parser.ts", "src/label.ts", "src/new.ts"] as const;
const TEST_FILE = "src/parser.test.ts";
const DEVIATION = "used a map in place of a list";
const OUTPUT = "parser.ts line 4: two is not three";
const F1 = "the parser drops the last line";
const F2 = "the label is never written";
const ADVICE = "name the flag";
const DISPUTE = "a queue was chosen, but one call in order is enough";
const SKIPPED = "the Windows paths were not opened";
const GAP = "the brief does not name the encoding";
const REASON = "the builder cannot reach the registry";
const SAYS = "it is all there already";
const MUTANT = "src/parser.ts:3:5:a1b2c3";
const MUTANT2 = "src/parser.ts:9:2:d4e5f6";

const triaged: Event = { _tag: "Triaged", doneWhen: ["the parser keeps every line", "the label follows the step"] };
const approved: Event = { _tag: "PlanApproved" };
const checked: Event = { _tag: "ChecksPassed", sha: SHA };
const builtOnPr: Event = { _tag: "Built", pr: PR };
const touched = { files: [TEST_FILE], from: SHA } as const;

const toBuild: ReadonlyArray<Event> = [triaged, { _tag: "Planned", plan: PLAN }, approved];
const toReview: ReadonlyArray<Event> = [...toBuild, builtOnPr, checked];
const toReviewNoPr: ReadonlyArray<Event> = [...toBuild, { _tag: "Built" }, checked];
const toShip: ReadonlyArray<Event> = [...toReview, { _tag: "ReviewPassed", sha: SHA }];
const toTask: ReadonlyArray<Event> = [
  triaged,
  {
    _tag: "Planned",
    plan: PLAN,
    tasks: [
      { title: "Write the parser", criteria: ["c1"], files: ["src/parser.ts"] },
      { title: "Write the label", criteria: ["c2"], files: ["src/label.ts"] },
    ],
  },
  approved,
];
const toTests: ReadonlyArray<Event> = [
  triaged,
  {
    _tag: "Planned",
    plan: PLAN,
    properties: [{ id: "p1", when: "a file ends", result: "its last line is kept", why: "text is lost", behavior: "new", code: [] }],
  },
  approved,
];
const failedReview: Event = { _tag: "ReviewFailed", sha: SHA, findings: [F1, F2], breaks: [true, false], advice: [ADVICE] };
const disputedFail: Event = { ...failedReview, disputes: [DISPUTE], skipped: [SKIPPED], gaps: [GAP] };
const disputedPass: Event = { _tag: "ReviewPassed", sha: SHA, advice: [ADVICE], disputes: [DISPUTE], skipped: [SKIPPED], gaps: [GAP] };
const toFindingTests: ReadonlyArray<Event> = [...toReview, failedReview];
const broke: Event = { _tag: "TestsBroke", sha: SHA2, files: [TEST_FILE], output: OUTPUT };
const surprised: Event = {
  _tag: "TestsWritten",
  sha: SHA2,
  files: [TEST_FILE],
  checked: [{ property: "p1", result: "green" }],
  found: [{ property: "p1", for: "already_passes", why: "it ran green" }],
};
const toMutants: ReadonlyArray<Event> = [
  ...toReview,
  {
    _tag: "Mutated",
    sha: SHA,
    found: 5,
    ran: 5,
    killed: 3,
    compileErrors: 0,
    known: 0,
    survived: [
      { mutant: MUTANT, mutator: "EqualityOperator", original: "a < b", replacement: "a <= b" },
      { mutant: MUTANT2, mutator: "BooleanLiteral", original: "true", replacement: "false" },
    ],
  },
];
const missed: Event = { _tag: "MutantsMissed", mutants: [MUTANT] };
const cannotCatch: Event = { _tag: "MutantsAnswered", sha: SHA, files: [], killed: [], cannot: [{ mutant: MUTANT, why: "both give the same text" }], noise: [] };
const landed: Event = { _tag: "ExamLanded", pr: RULES_PR, sha: SHA, files: ["AGENTS.md"] };
const toRules: ReadonlyArray<Event> = [
  triaged,
  { _tag: "Planned", plan: PLAN, exam: [{ path: "AGENTS.md", change: "add a rule", why: "the work needs it" }] },
  approved,
  landed,
];
const toLastRules: ReadonlyArray<Event> = [
  ...toRules,
  { _tag: "ExamRedo", note: "make the rule shorter" },
  landed,
  { _tag: "ExamRedo", note: "keep the old rule too" },
  landed,
];
const failedRules: Event = { _tag: "ExamRedo", note: `a review of the rule changes found:\n- ${F1}\n- ${F2}`, findings: [F1, F2], advice: [ADVICE] };
const passedRules: Event = { _tag: "ExamReviewed", sha: SHA, advice: [ADVICE] };

const M: Knobs = { tests: true, mutation: true };
const T: Knobs = { tests: true };
const SPENT: Knobs = { rounds: 0 };

/** Events that are only a stop or a question. */
const silent: ReadonlyArray<Case> = [
  { name: "a question before the plan", step: "AwaitAnswer", before: [], event: { _tag: "Asked", question: "Once a day?", options: ["yes", "no"] } },
  { name: "a question with no options", step: "AwaitAnswer", before: [], event: { _tag: "Asked", question: "How often?" } },
  ...(
    [
      ["triage", []],
      ["plan", [triaged]],
      ["build", toBuild],
      ["checks", [...toBuild, builtOnPr]],
      ["review with a PR", toReview],
      ["review with no PR", toReviewNoPr],
      ["fix", [...toReview, failedReview]],
      ["merge", toShip],
      ["review of the rule changes", toRules],
    ] as ReadonlyArray<readonly [string, ReadonlyArray<Event>]>
  ).map(([at, before]): Case => ({ name: `a stop at ${at}`, step: "Parked", before, event: { _tag: "Stuck", reason: REASON } })),
  { name: "tests written first that surprised", step: "AwaitTestsOk", config: T, before: toTests, event: surprised },
  { name: "tests for findings that surprised", step: "AwaitTestsOk", config: T, before: toFindingTests, event: surprised },
  { name: "mutants no test can catch", step: "AwaitMutantsOk", config: M, before: toMutants, event: cannotCatch },
  { name: "mutants missed for the last time", step: "Parked", config: M, before: [...toMutants, missed], event: missed },
  { name: "tests written first that did not run again", step: "Parked", config: T, before: [...toTests, broke], event: broke },
  { name: "tests for findings that did not run again", step: "Parked", config: T, before: [...toFindingTests, broke], event: broke },
  { name: "a builder that changed nothing", step: "Parked", before: toBuild, event: { _tag: "BuiltNothing", says: SAYS } },
  { name: "a merge that needs a yes", step: "AwaitShipOk", before: toShip, event: { _tag: "MergeAsked", reasons: ["it changes the CI file"] } },
];

const PASSED: ReadonlyArray<string | RegExp> = [/review passed/i, SHA.slice(0, 7), `1. ${ADVICE}`];
const FAILED: ReadonlyArray<string | RegExp> = [/review failed/i, SHA.slice(0, 7), `1. ${F1}`, `2. ${F2}`, `3. ${ADVICE}`];
const FAILED_LINE: ReadonlyArray<string | RegExp> = [/review failed/i, SHA.slice(0, 7)];
const TAIL = [SKIPPED, GAP];

/** The plan and the reviews that leave the lane waiting: their record is posted. */
const records: ReadonlyArray<Case> = [
  { name: "a plan", step: "AwaitPlanOk", before: [triaged], event: { _tag: "Planned", plan: PLAN, files: PLAN_FILES }, holds: [[ISSUE, [PLAN, ...PLAN_FILES]]] },
  { name: "a passed review of the rule changes", step: "AwaitExamOk", before: toRules, event: passedRules, holds: [[RULES_PR, [/passed/i, SHA.slice(0, 7), `1. ${ADVICE}`, `#${RULES_PR}`]], [ISSUE, [/passed/i]]] },
  {
    name: "a failed review of the rule changes, for the last time",
    step: "Parked",
    before: toLastRules,
    event: failedRules,
    holds: [[RULES_PR, [F1, F2, `3. ${ADVICE}`]], [ISSUE, [/sent back/i]]],
    without: ["went back to their writer 3 times"],
  },
  { name: "a passed review that questions a decision, on a PR", step: "AwaitDecision", before: toReview, event: disputedPass, holds: [[PR, [...PASSED, ...TAIL]], [ISSUE, PASSED]], without: [DISPUTE] },
  { name: "a passed review that questions a decision, with no PR", step: "AwaitDecision", before: toReviewNoPr, event: disputedPass, holds: [[ISSUE, [...PASSED, ...TAIL]]], without: [DISPUTE] },
  { name: "a failed review that questions a decision, on a PR", step: "AwaitDecision", before: toReview, event: disputedFail, holds: [[PR, [...FAILED, ...TAIL]], [ISSUE, FAILED_LINE]], without: [DISPUTE] },
  { name: "a failed review that questions a decision, with no PR", step: "AwaitDecision", before: toReviewNoPr, event: disputedFail, holds: [[ISSUE, [...FAILED, ...TAIL]]], without: [DISPUTE] },
  { name: "a failed review after the last fix, on a PR", step: "Parked", config: SPENT, before: toReview, event: failedReview, holds: [[PR, FAILED], [ISSUE, FAILED_LINE]] },
  { name: "a failed review after the last fix, with no PR", step: "Parked", config: SPENT, before: toReviewNoPr, event: failedReview, holds: [[ISSUE, FAILED]] },
  { name: "a passed review before a merge the repo asks about", step: "AwaitShipOk", config: { ask: true }, before: toReview, event: { _tag: "ReviewPassed", sha: SHA, advice: [ADVICE] }, holds: [[PR, PASSED], [ISSUE, PASSED]] },
];

/** The other events that hold a result and leave the lane waiting. */
const results: ReadonlyArray<Case> = [
  { name: "a build that changed the writer's tests", step: "AwaitTouchedOk", before: toBuild, event: { _tag: "Built", deviations: [DEVIATION], touched }, holds: [[ISSUE, [/built|saved/i, DEVIATION]]], without: [TEST_FILE] },
  { name: "a task that changed the writer's tests", step: "AwaitTouchedOk", before: toTask, event: { _tag: "TaskBuilt", deviations: [DEVIATION], touched }, holds: [[ISSUE, [/built|saved/i, DEVIATION]]], without: [TEST_FILE] },
  { name: "a fix that changed the writer's tests", step: "AwaitTouchedOk", before: [...toReview, failedReview], event: { _tag: "Fixed", deviations: [DEVIATION], touched }, holds: [[ISSUE, [/saved/i, DEVIATION]]], without: [TEST_FILE] },
  { name: "checks that failed after the last fix", step: "Parked", config: SPENT, before: [...toBuild, builtOnPr], event: { _tag: "ChecksFailed", sha: SHA, output: OUTPUT }, holds: [[ISSUE, [/checks failed/i, OUTPUT]]], without: ["the checks still fail"] },
  { name: "GitHub's CI that failed after the last fix", step: "Parked", config: SPENT, before: toShip, event: { _tag: "CiFailed", sha: SHA, output: OUTPUT }, holds: [[ISSUE, [/CI failed/, OUTPUT]]], without: ["CI checks still fail"] },
  { name: "a conflict with the default branch after the last fix", step: "Parked", config: SPENT, before: [...toBuild, builtOnPr], event: { _tag: "MainConflicts", files: ["src/parser.ts"] }, holds: [[ISSUE, [/conflict/i, "src/parser.ts"]]], without: ["one more round"] },
  { name: "a kept decision on a failed review after the last fix", step: "Parked", config: SPENT, before: [...toReview, disputedFail], event: { _tag: "DecisionKept" }, holds: [[ISSUE, [/keeps their decision/i]]], without: [DISPUTE] },
  { name: "a PR opened before a merge the repo asks about", step: "AwaitShipOk", config: { ask: true }, before: [...toReviewNoPr, { _tag: "ReviewPassed", sha: SHA }], event: { _tag: "Published", pr: PR }, holds: [[ISSUE, [`#${PR}`]]] },
];

const waiting: ReadonlyArray<Case> = [...silent, ...records, ...results];

/** Parts of any question or stop that `cirak next` puts to the owner. */
const ASKS = [
  /stopped:/i,
  /rounds spent/i,
  /choose (one|in)\b/i,
  /merge as it is/i,
  /cut the scope/i,
  /breaks a normal run/i,
  /which was wrong/i,
  /changed tests/i,
  /questions a decision/i,
  /which stands/i,
];

/** Words that speak to someone who has the owner's chat. */
const CHAT_WORDS = [/needs you/i, /your chat/i, /their chat/i, /\bsay\b[^.\n]*\b(ok|changes|resume)\b/i, /ask for\W+changes\b/i, /\*\*(ok|changes|resume)\*\*/i];

const expectHolds = (c: Case, posted: ReadonlyArray<Posted>) => {
  for (const [n, parts] of c.holds ?? []) {
    for (const part of parts) expect(textOn(posted, n), `${c.name}, on #${n}`).toMatch(part);
    // A review on a PR is linked from the issue.
    if (n !== ISSUE) expect(textOn(posted, ISSUE), `${c.name}, the link`).toContain(posted.find((p) => p.n === n)!.url);
  }
};

describe("an event that leaves the lane waiting on its owner", () => {
  it("p1: a stop or a question alone posts no comment on the issue or on a PR", async () => {
    for (const c of silent) {
      const { posted } = await moved(c);
      expect(posted.map((p) => p.body), c.name).toEqual([]);
    }
  });

  it("p2: over every waiting event, a comment holds only the result, without the question, the stop's reason or its choices", async () => {
    // The table reaches every step a person moves, so a new one cannot be forgotten here.
    expect([...new Set(waiting.map((c) => c.step))].sort()).toEqual(Object.keys(personEvents).sort());
    for (const c of [...results, ...records, ...silent]) {
      const { posted } = await moved(c);
      if (c.holds === undefined) expect(posted, c.name).toEqual([]);
      expectHolds(c, posted);
      for (const { body } of posted) {
        for (const ask of ASKS) expect(body, c.name).not.toMatch(ask);
        for (const own of c.without ?? []) expect(body, c.name).not.toContain(own);
      }
    }
  });

  it("p3: no comment speaks to the owner, on the issue, on a PR, or on the issue when GitHub refused the PR comment", async () => {
    for (const refusesPr of [false, true]) {
      for (const c of waiting) {
        const { posted } = await moved(c, [ADA], refusesPr);
        const label = `${c.name}, PR comment refused: ${refusesPr}`;
        if (refusesPr) for (const [, parts] of c.holds ?? []) for (const part of parts) expect(textOn(posted, ISSUE), label).toMatch(part);
        for (const { body } of posted) for (const words of CHAT_WORDS) expect(body, label).not.toMatch(words);
      }
    }
  });

  it("p4: the plan with its file list, and each review's result with its numbered findings and advice, are posted", async () => {
    const goingOn: ReadonlyArray<Case> = [
      { name: "a passed review that goes on", step: "Ship", before: toReview, event: { _tag: "ReviewPassed", sha: SHA, advice: [ADVICE] }, holds: [[PR, PASSED], [ISSUE, PASSED]] },
      { name: "a failed review that goes to a fix", step: "Fix", before: toReview, event: failedReview, holds: [[PR, FAILED], [ISSUE, FAILED_LINE]] },
      { name: "a failed review of the rule changes with a try left", step: "Exam", before: toRules, event: failedRules, holds: [[RULES_PR, [F1, F2, `3. ${ADVICE}`]], [ISSUE, [/sent back/i]]] },
    ];
    for (const c of [...records, ...goingOn]) {
      const { posted } = await moved(c);
      expectHolds(c, posted);
      if (c.event._tag !== "Planned") continue;
      const comments = posted.map(({ body }) => ({ login: ADA, association: "OWNER", at: "2026-12-30T10:00:00Z", body }));
      expect(plannedFilesIn(comments)).toEqual({ files: PLAN_FILES });
    }
  });

  it("p5: the issue has the needs-you label after every one of them", async () => {
    expect([...new Set(waiting.map((c) => c.step))].sort()).toEqual(Object.keys(personEvents).sort());
    for (const c of waiting) {
      const { labels } = await moved(c);
      expect(labels.at(-1), c.name).toEqual({ n: ISSUE, label: "cirak:needs-you" });
    }
  });
});

const CUT = "- **cut the scope**: say what to leave out; the rest gets one fix round";
const CLOSE = "- **close**: end the lane";
const MERGE = "- **merge as it is**: main is taken in and the checks run again; if they pass, it merges with no further review";
const SAY_CUT = "cut --note <what to leave out> [--drop <done-when ids, such as c2,c3>]";
const SAY_CLOSE = "close --why <why>";
const SPENT_WORDS = "Stopped: rounds spent: the build and 0 fixes, and it still fails.";
const SURPRISE = "- p1: its test passes on the default branch, before any build: the test does not see the change, or it is already done (it ran green)";
const TESTS_END = "\n\nBuild on them anyway, or send them back to the writer?";
const TOUCHED_END = `It changed tests the test writer wrote:\n- ${TEST_FILE}\n\nWhich was wrong, the test or the work? Take the changed tests, or put them back and fix the work?`;
const SAY_TOUCHED = ["approve (take the changed tests)", "changes --note <what the fixer should do instead>"];

describe("the owner's chat", () => {
  it("p6: `cirak next` asks the same question with the same answers at every waiting step and stop", async () => {
    const cases: ReadonlyArray<{ readonly step: Step; readonly config?: Knobs; readonly events: ReadonlyArray<Event>; readonly ask: string; readonly say: ReadonlyArray<string> }> = [
      { step: "AwaitAnswer", events: [{ _tag: "Asked", question: "Once a day?", options: ["yes", "no"] }], ask: "Once a day?\n\nOptions:\n- yes\n- no", say: ["answer --text <the answer, restated>"] },
      { step: "AwaitAnswer", events: [{ _tag: "Asked", question: "How often?" }], ask: "How often?", say: ["answer --text <the answer, restated>"] },
      {
        step: "AwaitPlanOk",
        events: toBuild.slice(0, 2),
        ask: `Approve this plan?\n\n${PLAN}`,
        say: ["approve", "approve --size <small or full> (change the size)", "changes --note <what to change>"],
      },
      {
        step: "AwaitExamOk",
        events: [...toRules, passedRules],
        ask: "The plan's rule changes are open as #20. They merge first, before any test or code:\n- AGENTS.md: add a rule (why: the work needs it)\n\nMerge them?",
        say: [
          "approve",
          "changes --note <what to change>",
          "cut --note <why> --drop <listed paths, with commas> (drop those rule changes)",
          "changes --replan --note <what to plan instead> (back to planning)",
        ],
      },
      {
        step: "AwaitTestsOk",
        config: T,
        events: [...toTests, surprised],
        ask: `The tests written first did not all do as their property says:\n${SURPRISE}${TESTS_END}`,
        say: ["approve (build on them)", "changes --note <what the writer should do>"],
      },
      {
        step: "AwaitTestsOk",
        config: T,
        events: [...toFindingTests, surprised],
        ask: `The tests for the review's findings did not all do as their property says:\n${SURPRISE}${TESTS_END}`,
        say: ["approve (fix on them)", "changes --note <what the writer should do>"],
      },
      {
        step: "AwaitMutantsOk",
        config: M,
        events: [...toMutants, cannotCatch],
        ask: `The test writer says no test can tell these mutants apart from the code:\n- ${MUTANT}: both give the same text\n\nA redo goes back to the test writer, who can only add new test files. If a test needs the code itself to change, let them live and file that change as its own issue.\n\nLet them live?`,
        say: ["approve (let them live)", "changes --note <how a new test file can tell them apart>"],
      },
      { step: "AwaitTouchedOk", events: [...toBuild, { _tag: "Built", touched }], ask: `The last build is saved, and waits on you. ${TOUCHED_END}`, say: SAY_TOUCHED },
      { step: "AwaitTouchedOk", events: [...toReview, failedReview, { _tag: "Fixed", touched }], ask: `The last fix is saved, and waits on you. ${TOUCHED_END}`, say: SAY_TOUCHED },
      {
        step: "AwaitDecision",
        events: [...toReview, disputedPass],
        ask: `The review says a decision you made is wrong:\n- ${DISPUTE}\n\nKeep your decision, or change it?`,
        say: ["approve (keep it)", "changes --note <the new decision>"],
      },
      { step: "AwaitShipOk", config: { ask: true }, events: toShip, ask: "Checks and review passed on #12. Merge it?", say: ["approve"] },
      {
        step: "AwaitShipOk",
        events: [...toShip, { _tag: "MergeAsked", reasons: ["it changes the CI file", "cem owns src"] }],
        ask: "Checks and review passed on #12. It needs your yes because it changes the CI file; and cem owns src. Merge it?",
        say: ["approve"],
      },
      {
        step: "AwaitShipOk",
        config: { rounds: 0, ask: true },
        events: [...toReview, failedReview, { _tag: "TakenAsIs" }, checked],
        ask: "Checks passed on #12, which you took as it is. Merge it?",
        say: ["approve"],
      },
      { step: "Parked", events: [...toBuild, { _tag: "Stuck", reason: REASON }], ask: `Stopped: ${REASON}`, say: ["resume"] },
      {
        step: "Parked",
        config: M,
        events: [...toMutants, missed, missed],
        ask: `Stopped: the writer's tests missed their mutants 2 times: ${MUTANT}. Approve to let them live, or resume for one more try.`,
        say: ["approve (let them live)", "resume"],
      },
      { step: "Parked", config: T, events: [...toTests, broke, broke], ask: `Stopped: the writer's tests failed to run 2 times: ${OUTPUT}. Resume for one more try.`, say: ["resume"] },
      {
        step: "Parked",
        events: [...toBuild, { _tag: "BuiltNothing", says: SAYS }],
        ask: `Stopped: the builder changed nothing this round: ${SAYS}. Approve to go on with the work as it is (the checks still run), or resume for one more try.`,
        say: ["approve (go on with the work as it is)", "resume"],
      },
      {
        step: "Parked",
        config: SPENT,
        events: [...toBuild, builtOnPr, { _tag: "MainConflicts", files: ["src/parser.ts"] }],
        ask: `${SPENT_WORDS} Resume for one more round, or close it.`,
        say: ["resume"],
      },
      {
        step: "Parked",
        config: SPENT,
        events: [...toReview, failedReview],
        ask: `${SPENT_WORDS}\n\nWhat is left:\n1. ${F1} (breaks a normal run: yes)\n2. ${F2} (breaks a normal run: no)\n\nChoose one:\n${MERGE}\n${CUT}\n${CLOSE}`,
        say: ["approve (merge as it is)", SAY_CUT, SAY_CLOSE],
      },
      {
        step: "Parked",
        config: SPENT,
        events: [...toTask, { _tag: "TaskBuilt" }, { _tag: "ChecksFailed", sha: SHA, output: OUTPUT }],
        ask: `${SPENT_WORDS}\n\nWhat is left:\n1. the checks still fail (breaks a normal run: yes)\n\nNot built yet: task 2 ("Write the label").\n\nChoose one:\n${CUT}\n${CLOSE}`,
        say: [SAY_CUT, SAY_CLOSE],
      },
    ];
    expect([...new Set(cases.map((c) => c.step))].sort()).toEqual(Object.keys(personEvents).sort());
    for (const { step, config, events, ask, say } of cases) {
      const got = await onLane(events, configOf(config), github().forge, (target) => next(target));
      expect(got, ask).toEqual({ mover: "person", step, at: events.length, ask, say });
    }
  });

  it("p7: the overlap warning names the other lane and the shared files, from a plan comment of today and from an older one", async () => {
    const theirs: Event = { _tag: "Planned", plan: "Work on the queue.", files: ["src/queue.ts", "src/jobs.ts", "src/theirs.ts"] };
    const { posted } = await moved({ name: "their plan", step: "AwaitPlanOk", before: [triaged], event: theirs });
    expect(posted).toHaveLength(1);
    const older =
      '**çırak** · Plan ready. Say **ok** in your chat (or `cirak approve`) to build it.\n\nWork on the queue.\n\n<!-- cirak:files ["src/queue.ts","src/jobs.ts","src/theirs.ts"] -->';
    const mine: Event = { _tag: "Planned", plan: PLAN, files: ["src/queue.ts", "src/jobs.ts", "src/mine.ts"] };
    for (const [label, body] of [["now", posted[0]!.body], ["older", older]] as const) {
      const { forge } = github({
        openIssues: () => Effect.succeed([{ number: 77, title: "The queue", labels: ["cirak:needs-you"], assignees: [BORA], changed: "2026-12-30T10:00:00Z" }]),
        issue: () =>
          Effect.succeed({
            title: "The queue",
            body: "the body",
            url: "https://github.com/acme/web/issues/77",
            open: true,
            comments: [{ login: BORA, association: "MEMBER", at: "2026-12-30T10:00:00Z", body }],
          }),
      });
      const got = await onLane([triaged, mine], configOf(), forge, (target) => next(target));
      if (got.mover !== "person") throw new Error(`the lane waits on ${got.mover}, not on a person`);
      const warning = got.ask.slice(0, got.ask.indexOf(PLAN));
      expect(warning, label).toContain("#77");
      expect(["src/queue.ts", "src/jobs.ts", "src/mine.ts", "src/theirs.ts"].filter((file) => warning.includes(file)), label).toEqual(["src/queue.ts", "src/jobs.ts"]);
    }
  });
});

describe("the take-over command", () => {
  it("p8: no comment of a parked lane holds it, whoever is assigned", async () => {
    const parks = waiting.filter((c) => c.step === "Parked" && ["ReviewFailed", "ChecksFailed", "Stuck"].includes(c.event._tag));
    expect(new Set(parks.map((c) => c.event._tag)).size).toBe(3);
    for (const assigned of [[ADA], [ADA, CEM], []]) {
      for (const c of parks) {
        const { posted } = await moved(c, assigned);
        for (const { body } of posted) expect(body, `${c.name}, assigned: ${assigned.join(" + ")}`).not.toContain("cirak operator --issue");
      }
    }
  });

  it("p9: a teammate who starts a parked lane's issue is refused in one line with the exact command", async () => {
    const parked: ReadonlyArray<Event> = [...toBuild, { _tag: "Stuck", reason: REASON }];
    for (const assigned of [[ADA], [ADA, CEM]]) {
      const changed: Array<string> = [];
      const hub = github(
        {
          login: () => Effect.succeed(BORA),
          assign: () => Effect.sync(() => void changed.push("assign")),
          unassign: () => Effect.sync(() => void changed.push("unassign")),
        },
        assigned,
      );
      const why = await onLane(parked, configOf(), hub.forge, (target) =>
        start(target, "bora-operator", { operator: false, issue: null }).pipe(
          Effect.result,
          Effect.map((got) => (got._tag === "Failure" ? got.failure.why : null)),
        ),
      );
      expect(why, assigned.join(" + ")).not.toBeNull();
      expect(why!.trim()).not.toMatch(/[\r\n]/);
      const command = new RegExp(`cirak operator --issue ${ISSUE} --take-issue ([A-Za-z0-9,-]+)`).exec(why!);
      expect(command, why!).not.toBeNull();
      expect(command![1]!.split(",").sort()).toEqual([...assigned].sort());
      expect(changed).toEqual([]);
      expect(hub.posted).toEqual([]);
    }
  });
});
