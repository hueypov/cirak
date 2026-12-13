/**
 * One issue's lane: where it stands, and what may move it.
 *
 * A lane is a fold of its events, oldest first, over `start`. `apply` is the only way a lane moves, and it refuses an
 * event the lane's current step does not take, so no state can be reached by a path the flow does not have.
 *
 *   Triage → Plan → AwaitPlanOk → (Tests → ProveTests →) Build → Check ⇄ Fix ⇄ Review → Publish → Ship (→ AwaitShipOk) → Done
 *
 * A review that says one of the owner's decisions is wrong waits on the owner first (AwaitDecision).
 *
 * A plan split into tasks runs each task as tea's plan lane does (stages/lane/view.ts): build, check, and a review of
 * that task's done-when lines, fixed until it passes; then the next task. After the last, one review over every line
 * (`task: null`) before Publish. A plan built as one gets only that last review.
 *
 * Tests first: when the plan names tests and the repo has a test check, a test writer commits them before any build,
 * and code proves they fail now. The builder starts from that commit.
 *
 * Until Publish the lane's commits stay on this machine: checks and review run there, and the PR is opened only for
 * work that passed both. A lane whose PR is open (`pr` set) skips Publish on later rounds.
 *
 * Check first takes the default branch in (CaughtUp, or MainConflicts to a fix round); Ship goes back to Check when
 * GitHub will not merge because the default branch moved (MainMoved), and to a fix round when GitHub's CI fails on the
 * PR (CiFailed).
 *
 * Any step can end Parked (a person must look) or Closed (triage found nothing to do).
 */
import { Schema } from "effect";
import { type Criteria, Criterion, CriterionId, criteriaOf, type Judged, withFound } from "./criteria.ts";

const Sha = Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9a-f]{40}$/)));
const Text = Schema.NonEmptyString;
const Pr = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)));

/** One part of a plan that a fresh builder builds and commits on its own: the criteria it meets, and its files. */
export const Task = Schema.Struct({ title: Text, criteria: Schema.Array(CriterionId), files: Schema.Array(Text) });
export type Task = typeof Task.Type;

/** Most tasks a plan may split into. */
export const MAX_TASKS = 4;

/** Everything that can happen to a lane, as kept on the ledger. */
export const Event = Schema.Union([
  Schema.TaggedStruct("Triaged", { doneWhen: Schema.NonEmptyArray(Text) }),
  /** `rule`: which of the bar's rules (bar.ts) the "no" is under; missing on lanes from before the bar. */
  Schema.TaggedStruct("NotActionable", { reason: Text, rule: Schema.optionalKey(Text) }),
  /** Triage found something only the owner can settle: what is asked, and the options (tea's ruling; missing on old lanes). */
  Schema.TaggedStruct("Asked", { question: Text, options: Schema.optionalKey(Schema.Array(Text)) }),
  /** The owner's answer to the question; triage runs again with it. */
  Schema.TaggedStruct("Answered", { answer: Text }),
  /**
   * `tasks`: set only when the plan splits into more than one; otherwise the whole plan is one build. `criteria`: set
   * only when the owner's note changed the done-when lines; the whole list, as revised.
   */
  Schema.TaggedStruct("Planned", {
    plan: Text,
    /** What each test the plan wants proves; missing when the plan says why it needs none. */
    tests: Schema.optionalKey(Schema.NonEmptyArray(Text)),
    tasks: Schema.optionalKey(Schema.Array(Task)),
    criteria: Schema.optionalKey(Schema.NonEmptyArray(Criterion)),
  }),
  Schema.TaggedStruct("PlanApproved", {}),
  /** The test writer's commit, saved on the lane, and the test files it changes. */
  Schema.TaggedStruct("TestsWritten", { sha: Sha, files: Schema.NonEmptyArray(Text) }),
  /** The test check fails at the tests' commit, as it must before the change: `failing` is its output. */
  Schema.TaggedStruct("TestsProven", { failing: Text }),
  /** The tests do not prove anything yet (they already pass): back to the writer. */
  Schema.TaggedStruct("TestsWeak", { why: Text }),
  Schema.TaggedStruct("PlanChangesAsked", { note: Text }),
  /** One task of a split plan is built and pushed to the lane's branch; the next task's builder starts from it. */
  Schema.TaggedStruct("TaskBuilt", { deviations: Schema.optionalKey(Schema.Array(Text)) }),
  /**
   * The last build is saved on the lane. `summary`: the builder's, for the PR's text. `pr`: only on lanes from before
   * Publish, which opened the PR here.
   */
  Schema.TaggedStruct("Built", {
    pr: Schema.optionalKey(Pr),
    summary: Schema.optionalKey(Text),
    deviations: Schema.optionalKey(Schema.Array(Text)),
  }),
  /** Code pushed the reviewed lane and opened its PR (or found the one already open). */
  Schema.TaggedStruct("Published", { pr: Pr }),
  /** Code merged the default branch into the lane, cleanly, and saved it as `sha`. */
  Schema.TaggedStruct("CaughtUp", { sha: Sha }),
  /** Merging the default branch into the PR conflicts in these files. */
  Schema.TaggedStruct("MainConflicts", { files: Schema.NonEmptyArray(Text) }),
  /** GitHub would not merge, and the default branch is not in the PR: catch up and check again. */
  Schema.TaggedStruct("MainMoved", {}),
  /** `mutants`: mutants of the added lines no test caught (mutation.ts). Advice only: shown to the review and in the PR. */
  Schema.TaggedStruct("ChecksPassed", { sha: Sha, mutants: Schema.optionalKey(Schema.Array(Text)) }),
  Schema.TaggedStruct("ChecksFailed", { sha: Sha, output: Text }),
  /** GitHub's CI failed on the PR at `sha`; `output` is the failed jobs' log ends. */
  Schema.TaggedStruct("CiFailed", { sha: Sha, output: Text }),
  /** `judged`: each criterion at the version the review passed it. Merge needs every current one (ready.ts). */
  Schema.TaggedStruct("ReviewPassed", {
    sha: Sha,
    /** The main the reviewed head left, so a later head that only took main in can carry this review. */
    base: Schema.optionalKey(Sha),
    /** Set when no reviewer ran: the review at this head, carried here because only main moved (tea's carry). */
    carried: Schema.optionalKey(Sha),
    judged: Schema.optionalKey(Schema.Array(Schema.Struct({ id: CriterionId, version: Schema.Int }))),
    /** Findings under rules the owner's ratings made advice only: shown, never blocking. */
    advice: Schema.optionalKey(Schema.Array(Text)),
    /** Findings that say one of the owner's decisions is wrong, both sides: the owner says which stands. */
    disputes: Schema.optionalKey(Schema.NonEmptyArray(Text)),
    /** What the reviewer did not look at, and why. */
    skipped: Schema.optionalKey(Schema.Array(Text)),
  }),
  /**
   * `findings`: what must change. `rows`: the review's grade on each line it could see, every verdict kept. `found`:
   * what has to be true for each finding no line covers: each becomes a line of its own (criteria.ts, `withFound`).
   */
  Schema.TaggedStruct("ReviewFailed", {
    sha: Sha,
    findings: Schema.NonEmptyArray(Text),
    rows: Schema.optionalKey(Schema.Array(Schema.Struct({ id: CriterionId, version: Schema.Int, grade: Schema.Literals(["pass", "fail"]) }))),
    found: Schema.optionalKey(Schema.Array(Text)),
    advice: Schema.optionalKey(Schema.Array(Text)),
    disputes: Schema.optionalKey(Schema.NonEmptyArray(Text)),
    skipped: Schema.optionalKey(Schema.Array(Text)),
  }),
  /** The owner kept the decisions a review questioned: the review's own outcome goes on. */
  Schema.TaggedStruct("DecisionKept", {}),
  /** The owner sided with the review against a decision: `note` is the new decision, and the work is fixed to it. */
  Schema.TaggedStruct("DecisionChanged", { note: Text }),
  Schema.TaggedStruct("Fixed", { summary: Schema.optionalKey(Text), deviations: Schema.optionalKey(Schema.Array(Text)) }),
  Schema.TaggedStruct("HeadMoved", { sha: Sha }),
  /**
   * The owner must say yes before this merges, for these reasons: it touches files CODEOWNERS gives to others, or files
   * that judge the work (exam.ts).
   */
  Schema.TaggedStruct("MergeAsked", { reasons: Schema.NonEmptyArray(Text) }),
  Schema.TaggedStruct("ShipApproved", {}),
  Schema.TaggedStruct("Merged", { sha: Sha }),
  Schema.TaggedStruct("Stuck", { reason: Text }),
  /** `recheck`: the person fixed what was outside the PR (main, a check); run the checks again before anything else. */
  Schema.TaggedStruct("Resumed", { recheck: Schema.optionalKey(Schema.Boolean) }),
]);
export type Event = typeof Event.Type;
export type EventTag = Event["_tag"];

/**
 * What a lane carries once triage and the plan are done. `deviations`: where the builders and fixers left the plan,
 * oldest first. `tasks`: the plan's split, empty when it is built as one.
 */
export type Brief = {
  readonly criteria: Criteria;
  readonly plan: string;
  readonly tasks: ReadonlyArray<Task>;
  readonly deviations: ReadonlyArray<string>;
  readonly tests: TestsPlan;
};

/** The tests the plan wants before the build: none, wanted, or written and proven to fail at `sha`. */
export type TestsPlan =
  | { readonly _tag: "None" }
  | { readonly _tag: "Wanted"; readonly what: ReadonlyArray<string> }
  | {
      readonly _tag: "Proven";
      readonly what: ReadonlyArray<string>;
      readonly sha: string;
      readonly files: ReadonlyArray<string>;
      readonly failing: string;
    };

/** Times the tests may come back too weak before a person looks. */
export const TEST_TRIES = 2;

/** How many builds the plan takes: one per task, or one for the whole plan. */
export const buildsOf = (brief: Brief): number => Math.max(1, brief.tasks.length);

/**
 * How much was open after each failed check or review, oldest first, with where it came from: the stall rule reads it.
 * A check or CI that fails counts 1; a review counts its failed rows and findings; a conflict with main counts 1.
 */
export type Open = { readonly from: Problem["from"]; readonly open: number };
export type Opens = ReadonlyArray<Open>;

/**
 * The stall rule, tea's: fixing goes on while what is open keeps reaching a new lowest. It stops when the last two
 * rounds from the same place (checks, review or main) both failed to go below the lowest before them. Pure.
 */
export const stalled = (opens: Opens): boolean => {
  const last = opens.at(-1);
  if (!last) return false;
  const same = opens.filter((o) => o.from === last.from).map((o) => o.open);
  if (same.length < 3) return false;
  const before = Math.min(...same.slice(0, -2));
  return Math.min(...same.slice(-2)) >= before;
};

/** How many things a problem leaves open, for the stall rule. */
const openOf = (problem: Problem): number => (problem.from === "review" ? problem.findings.length : 1);

/** Why a fix round was started. */
export type Problem =
  | { readonly from: "checks"; readonly output: string }
  | { readonly from: "ci"; readonly output: string }
  | { readonly from: "review"; readonly findings: ReadonlyArray<string> }
  | { readonly from: "main"; readonly files: ReadonlyArray<string> };

/** A question triage asked, and the owner's answer. */
export type QA = { readonly question: string; readonly answer: string };

export type Lane =
  /** `answers`: what the owner already answered for triage, oldest first. */
  | { readonly _tag: "Triage"; readonly answers: ReadonlyArray<QA> }
  | { readonly _tag: "AwaitAnswer"; readonly question: string; readonly options: ReadonlyArray<string>; readonly answers: ReadonlyArray<QA> }
  | { readonly _tag: "Plan"; readonly criteria: Criteria; readonly note: string | null }
  /** `tests`: what the plan's tests prove; empty when it needs none. */
  | { readonly _tag: "AwaitPlanOk"; readonly criteria: Criteria; readonly plan: string; readonly tasks: ReadonlyArray<Task>; readonly tests: ReadonlyArray<string> }
  /** `note`: why code sent the last tests back, if it did. */
  | { readonly _tag: "Tests"; readonly brief: Brief; readonly tries: number; readonly note: string | null }
  | { readonly _tag: "ProveTests"; readonly brief: Brief; readonly tries: number; readonly sha: string; readonly files: ReadonlyArray<string> }
  /** `task`: which build this is, from 0, below `buildsOf(brief)`. */
  | { readonly _tag: "Build"; readonly brief: Brief; readonly task: number }
  /** `pr`: null until Publish opens it. `task`: the task whose review this loop works toward, or null for the last review over every line. */
  | ({ readonly _tag: "Check" } & Looping)
  | ({ readonly _tag: "Review"; readonly sha: string } & Looping)
  | ({ readonly _tag: "Fix"; readonly problem: Problem } & Looping)
  /** Checks and review passed at `sha`, on this machine: code pushes it and opens the PR. */
  | { readonly _tag: "Publish"; readonly brief: Brief; readonly round: number; readonly opens: Opens; readonly sha: string; readonly judged: ReadonlyArray<Judged> }
  /** `judged`: what the passing review graded, at `sha`. `approved`: the owner said yes to merging this head. */
  | ({ readonly _tag: "Ship"; readonly approved: boolean } & Shipping)
  /** `reasons`: why this merge needs the owner; empty when the repo asks before every merge. */
  | ({ readonly _tag: "AwaitShipOk"; readonly reasons: ReadonlyArray<string> } & Shipping)
  /**
   * A review says one of the owner's decisions is wrong (tea: the review's end waits on the owner's answer). `then`:
   * where the review's own verdict takes the lane if the decision stands. `review` and `findings`: the review round, to
   * fix from if the owner sides with the review.
   */
  | {
      readonly _tag: "AwaitDecision";
      readonly disputes: ReadonlyArray<string>;
      readonly then: Lane;
      readonly review: Looping;
      readonly findings: ReadonlyArray<string>;
    }
  | { readonly _tag: "Done"; readonly pr: number; readonly sha: string }
  | { readonly _tag: "Closed"; readonly reason: string }
  | { readonly _tag: "Parked"; readonly reason: string; readonly from: Resumable };

/** What a lane carries from a passing review to the merge. */
type Shipping = {
  readonly brief: Brief;
  readonly pr: number;
  readonly round: number;
  readonly opens: Opens;
  readonly sha: string;
  readonly judged: ReadonlyArray<Judged>;
};

/** To the merge: straight to Ship, or through the owner's yes when the repo asks before every merge. */
const toShip = (s: Shipping, rules: Rules): Lane => {
  const shipping: Shipping = { brief: s.brief, pr: s.pr, round: s.round, opens: s.opens, sha: s.sha, judged: s.judged };
  return rules.askBeforeShip ? { _tag: "AwaitShipOk", ...shipping, reasons: [] } : { _tag: "Ship", ...shipping, approved: false };
};

/** A lane a person can send back to work: any step that is not finished or already parked. */
export type Resumable = Exclude<Lane, { _tag: "Done" | "Closed" | "Parked" }>;
export type Step = Lane["_tag"];

export const start: Lane = { _tag: "Triage", answers: [] };

export type Rules = {
  /** The most fix rounds a lane ever takes, stalled or not: a safety cap. The stall rule stops it first. */
  readonly rounds: number;
  /** Ask a person before merging, even when checks and review pass. */
  readonly askBeforeShip: boolean;
  /** The repo has a test check, so a plan's tests are written and proven before the build. */
  readonly testsFirst: boolean;
};

export class Refused extends Error {
  readonly _tag = "Refused";
  readonly step: Step;
  readonly event: EventTag;
  constructor(step: Step, event: EventTag) {
    super(`a lane at ${step} does not take ${event}`);
    this.step = step;
    this.event = event;
  }
}

type Looping = { readonly brief: Brief; readonly pr: number | null; readonly round: number; readonly opens: Opens; readonly task: number | null };

/** A loop as a step hands it on: after Publish there is no task left (`task` missing means null). */
type LoopFrom = Omit<Looping, "task"> & { readonly task?: number | null };

/** Back to the checks, keeping the loop's count and history. */
const checkAgain = (lane: LoopFrom, brief: Brief = lane.brief): Lane => ({
  _tag: "Check",
  brief,
  pr: lane.pr,
  round: lane.round,
  opens: lane.opens,
  task: lane.task ?? null,
});

/** The done-when ids a review judges: one task's, or every line when `task` is null. Pure. */
export const judgedIds = (brief: Brief, task: number | null): ReadonlyArray<string> =>
  task === null ? brief.criteria.map((c) => c.id) : (brief.tasks[task]?.criteria ?? []);

const fix = (lane: LoopFrom, problem: Problem, rules: Rules): Lane => {
  const opens = [...lane.opens, { from: problem.from, open: openOf(problem) }];
  const fixing: Resumable = { _tag: "Fix", brief: lane.brief, pr: lane.pr, round: lane.round + 1, opens, task: lane.task ?? null, problem };
  if (fixing.round > rules.rounds) return { _tag: "Parked", reason: `${rules.rounds} fix rounds used and it still fails`, from: fixing };
  if (stalled(opens)) {
    const counts = opens.filter((o) => o.from === problem.from).map((o) => o.open);
    const where = { review: "review", main: "merge with main", checks: "checks", ci: "GitHub CI" }[problem.from];
    return {
      _tag: "Parked",
      reason: `fixing has stalled: the ${where} left ${counts.join(", ")} open over its rounds, with no new lowest in the last two. Resume to give it one more round.`,
      from: fixing,
    };
  }
  return fixing;
};

/** A review's findings no line covers, as lines of their own; under the task under review, when there is one (tea). Pure. */
const withFoundIn = (brief: Brief, found: ReadonlyArray<string>, task: number | null): Brief => {
  const criteria = withFound(brief.criteria, found);
  const added = criteria.slice(brief.criteria.length).map((c) => c.id);
  if (task === null || added.length === 0) return { ...brief, criteria };
  return { ...brief, criteria, tasks: brief.tasks.map((t, i) => (i === task ? { ...t, criteria: [...t.criteria, ...added] } : t)) };
};

const isResumable = (lane: Lane): lane is Resumable =>
  lane._tag !== "Done" && lane._tag !== "Closed" && lane._tag !== "Parked";

/** Moves a lane by one event, or refuses it. */
export const apply = (lane: Lane, event: Event, rules: Rules): Lane => {
  const refuse = (): never => {
    throw new Refused(lane._tag, event._tag);
  };

  if (event._tag === "Stuck") {
    return isResumable(lane) ? { _tag: "Parked", reason: event.reason, from: lane } : refuse();
  }

  switch (lane._tag) {
    case "Triage":
      if (event._tag === "Triaged") return { _tag: "Plan", criteria: criteriaOf(event.doneWhen), note: null };
      if (event._tag === "NotActionable") return { _tag: "Closed", reason: event.reason };
      if (event._tag === "Asked") return { _tag: "AwaitAnswer", question: event.question, options: event.options ?? [], answers: lane.answers };
      return refuse();
    case "AwaitAnswer":
      return event._tag === "Answered"
        ? { _tag: "Triage", answers: [...lane.answers, { question: lane.question, answer: event.answer }] }
        : refuse();
    case "Plan":
      return event._tag === "Planned"
        ? { _tag: "AwaitPlanOk", criteria: event.criteria ?? lane.criteria, plan: event.plan, tasks: event.tasks ?? [], tests: event.tests ?? [] }
        : refuse();
    case "AwaitPlanOk":
      if (event._tag === "PlanApproved") {
        const wanted = rules.testsFirst && lane.tests.length > 0;
        const brief: Brief = {
          criteria: lane.criteria,
          plan: lane.plan,
          tasks: lane.tasks,
          deviations: [],
          tests: wanted ? { _tag: "Wanted", what: lane.tests } : { _tag: "None" },
        };
        return wanted ? { _tag: "Tests", brief, tries: 0, note: null } : { _tag: "Build", brief, task: 0 };
      }
      if (event._tag === "PlanChangesAsked") return { _tag: "Plan", criteria: lane.criteria, note: event.note };
      return refuse();
    case "Tests":
      return event._tag === "TestsWritten"
        ? { _tag: "ProveTests", brief: lane.brief, tries: lane.tries, sha: event.sha, files: event.files }
        : refuse();
    case "ProveTests": {
      if (event._tag === "TestsProven") {
        const what = lane.brief.tests._tag === "None" ? [] : lane.brief.tests.what;
        const tests: TestsPlan = { _tag: "Proven", what, sha: lane.sha, files: lane.files, failing: event.failing };
        return { _tag: "Build", brief: { ...lane.brief, tests }, task: 0 };
      }
      if (event._tag !== "TestsWeak") return refuse();
      const again: Resumable = { _tag: "Tests", brief: lane.brief, tries: lane.tries + 1, note: event.why };
      return again.tries >= TEST_TRIES
        ? { _tag: "Parked", reason: `the tests came back too weak ${again.tries} times: ${event.why}`, from: again }
        : again;
    }
    case "Build": {
      const last = lane.task === buildsOf(lane.brief) - 1;
      const split = lane.brief.tasks.length > 1;
      const brief = { ...lane.brief, deviations: [...lane.brief.deviations, ...("deviations" in event ? (event.deviations ?? []) : [])] };
      if (event._tag === "TaskBuilt" && !last) return { _tag: "Check", brief, pr: null, round: 0, opens: [], task: lane.task };
      if (event._tag === "Built" && last) return { _tag: "Check", brief, pr: event.pr ?? null, round: 0, opens: [], task: split ? lane.task : null };
      return refuse();
    }
    case "Check":
      if (event._tag === "ChecksPassed") return { ...lane, _tag: "Review", sha: event.sha };
      if (event._tag === "ChecksFailed") return fix(lane, { from: "checks", output: event.output }, rules);
      if (event._tag === "CaughtUp") return lane;
      if (event._tag === "MainConflicts") return fix(lane, { from: "main", files: event.files }, rules);
      return refuse();
    case "Review": {
      if (event._tag === "HeadMoved") return checkAgain(lane);
      if (event._tag !== "ReviewPassed" && event._tag !== "ReviewFailed") return refuse();
      const after = (lane: Extract<Lane, { _tag: "Review" }>): Lane => {
        if (event._tag === "ReviewFailed") return fix(lane, { from: "review", findings: event.findings }, rules);
        if (event.sha !== lane.sha) return checkAgain(lane);
        if (lane.task !== null)
          return lane.task < buildsOf(lane.brief) - 1
            ? { _tag: "Build", brief: lane.brief, task: lane.task + 1 }
            : { ...lane, task: null };
        const judged = event.judged ?? [];
        if (lane.pr === null)
          return { _tag: "Publish", brief: lane.brief, round: lane.round, opens: lane.opens, sha: lane.sha, judged };
        return toShip({ ...lane, pr: lane.pr, judged }, rules);
      };
      const found = event._tag === "ReviewFailed" ? (event.found ?? []) : [];
      const reviewed = found.length ? { ...lane, brief: withFoundIn(lane.brief, found, lane.task) } : lane;
      const then = after(reviewed);
      if (!event.disputes) return then;
      const findings = event._tag === "ReviewFailed" ? event.findings : [];
      return { _tag: "AwaitDecision", disputes: event.disputes, then, review: reviewed, findings };
    }
    case "AwaitDecision":
      if (event._tag === "DecisionKept") return lane.then;
      if (event._tag === "DecisionChanged")
        return fix(lane.review, { from: "review", findings: [...lane.findings, `The owner changed a decision the review questioned: ${event.note}`] }, rules);
      return refuse();
    case "Fix":
      return event._tag === "Fixed"
        ? checkAgain(lane, { ...lane.brief, deviations: [...lane.brief.deviations, ...(event.deviations ?? [])] })
        : refuse();
    case "Publish":
      return event._tag === "Published" ? toShip({ ...lane, pr: event.pr }, rules) : refuse();
    case "AwaitShipOk":
      if (event._tag === "ShipApproved") {
        const { reasons: _, ...shipping } = lane;
        return { ...shipping, _tag: "Ship", approved: true };
      }
      if (event._tag === "HeadMoved") return checkAgain(lane);
      return refuse();
    case "Ship":
      if (event._tag === "Merged") return { _tag: "Done", pr: lane.pr, sha: event.sha };
      if (event._tag === "HeadMoved" || event._tag === "MainMoved") return checkAgain(lane);
      if (event._tag === "CiFailed") return event.sha === lane.sha ? fix(lane, { from: "ci", output: event.output }, rules) : checkAgain(lane);
      if (event._tag === "MergeAsked" && !lane.approved) {
        const { approved: _, ...shipping } = lane;
        return { ...shipping, _tag: "AwaitShipOk", reasons: event.reasons };
      }
      return refuse();
    case "Parked": {
      if (event._tag !== "Resumed") return refuse();
      const from = lane.from;
      if (event.recheck !== true) return from;
      return "round" in from ? checkAgain({ pr: null, task: null, ...from }) : refuse();
    }
    case "Done":
    case "Closed":
      return refuse();
  }
};

export const fold = (events: Iterable<Event>, rules: Rules): Lane => {
  let lane: Lane = start;
  for (const event of events) lane = apply(lane, event, rules);
  return lane;
};

/** Who moves the lane next. */
export type Mover = "agent" | "code" | "person" | "nobody";

export const moverOf = (lane: Lane): Mover => {
  switch (lane._tag) {
    case "Tests":
    case "Build":
    case "Fix":
      return "agent";
    case "Triage":
    case "Plan":
    case "Check":
    case "Review":
    case "ProveTests":
    case "Publish":
    case "Ship":
      return "code";
    case "AwaitAnswer":
    case "AwaitPlanOk":
    case "AwaitShipOk":
    case "AwaitDecision":
    case "Parked":
      return "person";
    case "Done":
    case "Closed":
      return "nobody";
  }
};

/** The events an agent may record at each agent step (Triage, Plan and Review are run by code, lean, and answer a form instead). Anything else is refused before it reaches the ledger. */
export const agentEvents = {
  // Built and Fixed come from `cirak built` / `cirak fixed`: code saves the commits on the lane and keeps the event.
  Tests: ["Stuck"],
  Build: ["Stuck"],
  Fix: ["Stuck"],
} as const satisfies Partial<Record<Step, ReadonlyArray<EventTag>>>;

/** The events a person may give at each person step. */
export const personEvents = {
  AwaitAnswer: ["Answered"],
  AwaitPlanOk: ["PlanApproved", "PlanChangesAsked"],
  AwaitShipOk: ["ShipApproved"],
  AwaitDecision: ["DecisionKept", "DecisionChanged"],
  Parked: ["Resumed"],
} as const satisfies Partial<Record<Step, ReadonlyArray<EventTag>>>;
