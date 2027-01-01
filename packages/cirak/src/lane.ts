/**
 * One issue's lane: where it stands, and what may move it.
 *
 * A lane is a fold of its events, oldest first, over `start`. `apply` is the only way a lane moves, and it refuses an
 * event the lane's current step does not take, so no state can be reached by a path the flow does not have.
 *
 *   Triage → Plan → AwaitPlanOk → (Exam → ExamReview → AwaitExamOk → ExamMerge →) (Tests (→ AwaitTestsOk) →) Build → Check (→ Mutate (→ AnswerMutants (→ AwaitMutantsOk)))
 *     ⇄ (TestFindings (→ AwaitTestsOk) →) Fix ⇄ Review → Publish → Ship (→ AwaitShipOk) → Done
 *
 * A review that says one of the owner's decisions is wrong waits on the owner first (AwaitDecision).
 *
 * A build or fix that changes a file the test writer wrote, in any round, keeps its work and waits on the owner
 * (AwaitTouchedOk). Their yes goes on to the checks; a send-back has code put those files back (PutBack), then one Fix.
 *
 * A plan split into tasks runs each task as tea's plan lane does (stages/lane/view.ts): build, check, and a review of
 * that task's done-when lines, fixed until it passes; then (GiveTests →) the next task. After the last, one review over every line
 * (`task: null`) before Publish. A plan built as one gets only that last review.
 *
 * Rule changes first (tea's exam step): rule files the plan lists are written by a lean writer that builds nothing, land
 * in a PR of their own, are checked and reviewed by code against one line per change (tea's exam_review), and merge
 * only after the owner's yes, before any test or code. While their PR waits on the owner, the owner may also drop some of
 * them (ExamCut: the rest is written again, or the work starts when none is left) or go back to Plan with a note
 * (PlanChangesAsked).
 *
 * Tests first (tea's test writer, testwriter.ts): when the plan has properties and the repo has a test command, a lean
 * writer writes one test each before any build, and code runs them on the default branch: a `new` property's must fail
 * there, an `existing` one's must pass. A surprise asks the owner. The builder starts from the tests' commit.
 * In a split plan the tests of later tasks are held back after that run, so an earlier task's checks never see them. Once
 * the review of the task before passes, code puts a task's tests on the lane (GiveTests), then its build starts.
 * A failed review goes to the same writer first (tea, routes.ts:332): one test per finding, on the lane's head, which
 * must fail there. Then the fix round makes them pass, and may not change them.
 *
 * Mutation (tea's, mutation.ts): after the checks pass, Stryker mutates the added lines. Every mutant that lives goes to
 * the test writer: a test that kills it, or why none can (the owner says) or should (noise, the owner rates it).
 *
 * A small issue (the plan's `size`, or the owner's word with their yes) skips both: the builder and fixer write the few
 * tests it needs, and the review judges them.
 *
 * Until Publish the lane's commits stay on this machine: checks and review run there, and the PR is opened only for
 * work that passed both. A lane whose PR is open (`pr` set) skips Publish on later rounds.
 *
 * Check first takes the default branch in (CaughtUp, or MainConflicts to a fix round); Ship goes back to Check when
 * the default branch moved, or its checks or install changed (MainMoved), and to a fix round when GitHub's CI fails on the
 * PR (CiFailed). Ship first gives a new decision record its PR's number (RecordNamed), which keeps the review and any yes.
 *
 * A lane on another branch moves to the default one when that branch has merged there (BaseMoved). It can come at any step
 * of a live lane: one after the checks goes back to them, since they ran on the old base.
 *
 * When the fix rounds are spent, or fixing stalls, the lane parks with a `Stop`: what is left, and whether the checks
 * passed there. The owner then takes the work as it is (TakenAsIs: checks again, then Publish and Ship with no mutation
 * and no review), cuts the scope for one more fix round (ScopeCut), or closes it. A plain resume is refused where the
 * owner's words are read (work.ts, `say`), not here: older lanes on the ledger were resumed from such a stop.
 *
 * Any step can end Parked (a person must look) or Closed (triage found nothing to do, or the owner closed it). A lane
 * the owner closed with the issue kept open can start over from Triage (Restarted); every other Closed is final.
 *
 * A start that had other lanes' branches to look at keeps the new lane's own branch first, at Triage (Started). A lane
 * without it has the issue's first name (work.ts, `branchOf`). A lane started on another branch than the default one keeps
 * that there too, as its `base`: what it builds on, and is checked and reviewed against (work.ts, `baseOf`). One that continues from a branch's commits (`continues`)
 * has no test writer before its first build, which starts from them: the builder adds the missing tests.
 */
import { Schema } from "effect";
import { type Criteria, Criterion, CriterionId, criteriaOf, type Judged, nextOf, withFound } from "./criteria.ts";
import { ExamChange } from "./exam.ts";
import { Raised } from "./findings.ts";
import { Lives, type Survived, Survived as SurvivedSchema } from "./mutant.ts";
import { Job, Pointer } from "./guides.ts";
import { Checked, Found, Property } from "./testwriter.ts";

const Sha = Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9a-f]{40}$/)));
const Text = Schema.NonEmptyString;
const Pr = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)));

/** What a pass of the checks ran: the install command, and each check's name and command. */
export const Covered = Schema.Struct({
  install: Schema.Array(Schema.String),
  checks: Schema.Array(Schema.Struct({ name: Schema.String, run: Schema.Array(Schema.String) })),
});
export type Covered = typeof Covered.Type;

/**
 * One part of a plan that a fresh builder builds and commits on its own: the criteria it meets, and its files. `api`: the
 * public names it adds. Missing: none, or a plan from before issue #191, which has one `api` for all its tasks.
 */
export const Task = Schema.Struct({ title: Text, criteria: Schema.Array(CriterionId), files: Schema.Array(Text), api: Schema.optionalKey(Text) });
export type Task = typeof Task.Type;

/** The names of every task, in task order; null when no task has its own. Pure. */
export const apiOf = (tasks: ReadonlyArray<Pick<Task, "api">>): string | null => tasks.flatMap((t) => t.api ?? []).join("\n\n") || null;

/** A later task's tests, held back until it starts: the files, as they are at commit `from`. */
export type Held = { readonly from: string; readonly files: ReadonlyArray<string> };

/**
 * A task on the lane. `held` goes with its task, so a cut that shifts the numbers cannot mix them up. Once the task has its
 * tests, `held` is only those another file kept off the lane (`TestsGiven`). Missing: none are held. `planned`: its number
 * in the plan's text, from 1, once a cut gave it another (`withoutLines`). Missing: the two are the same.
 */
export type LaneTask = Task & { readonly held?: Held; readonly planned?: number };

/**
 * Every path held for a task, with the task's number from 1: a later task's tests, and those another file kept off the
 * lane. A change at one stops the lane (work.ts, `touchedIn`), and the briefs name each. A cut task takes its own along. Pure.
 */
export const heldPaths = (tasks: ReadonlyArray<LaneTask>): ReadonlyArray<{ readonly path: string; readonly n: number; readonly title: string }> =>
  tasks.flatMap((t, i) => (t.held?.files ?? []).map((path) => ({ path, n: i + 1, title: t.title })));

/** Most tasks a plan may split into. */
export const MAX_TASKS = 4;

/** Most properties a small plan may have. */
export const MAX_SMALL_PROPERTIES = 5;

/** Whether the plan calls the issue small, and why. A small lane skips the test writer and the mutation step. */
export const Size = Schema.Struct({ small: Schema.Boolean, why: Text });
export type Size = typeof Size.Type;

/** Every limit a plan breaks that a small one must keep, one sentence each. Pure. */
export const smallProblems = (plan: {
  readonly tasks: ReadonlyArray<unknown>;
  readonly exam: ReadonlyArray<unknown>;
  readonly properties: ReadonlyArray<unknown>;
}): ReadonlyArray<string> => [
  ...(plan.tasks.length > 1 ? [`A small plan is one task, and this one has ${plan.tasks.length}.`] : []),
  ...(plan.exam.length > 0 ? ["A small plan has no rule change, and this one has some in exam."] : []),
  ...(plan.properties.length > MAX_SMALL_PROPERTIES
    ? [`A small plan has at most ${MAX_SMALL_PROPERTIES} properties, and this one has ${plan.properties.length}.`]
    : []),
];

/**
 * The test writer's files a build or fix changed, which the owner must judge. `from`: the lane's head before that round.
 * An event without it changed no such file, or is from before issue #22.
 */
const Touched = Schema.Struct({ files: Schema.NonEmptyArray(Text), from: Sha });
type Touched = typeof Touched.Type;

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
    /** Every file the plan changes, its rule files too, each once. Missing: a plan from before #152. */
    files: Schema.optionalKey(Schema.NonEmptyArray(Text)),
    /** Missing: a plan from before issue #96, which takes the full process. */
    size: Schema.optionalKey(Size),
    /** The claims a test checks, `p1`…; missing when the plan says why it needs none. */
    properties: Schema.optionalKey(Schema.NonEmptyArray(Property)),
    /** The public names a `new` property's test compiles against, as a TypeScript block. In a split plan, every task's, in task order. */
    api: Schema.optionalKey(Text),
    /** Rule files the plan changes: they land first, in a PR of their own. */
    exam: Schema.optionalKey(Schema.NonEmptyArray(ExamChange)),
    /** The new decision record the work adds, as its draft path (record.ts). Missing: none, or a plan from before #132. */
    record: Schema.optionalKey(Text),
    tasks: Schema.optionalKey(Schema.Array(Task)),
    criteria: Schema.optionalKey(Schema.NonEmptyArray(Criterion)),
    /** Places worth reading. Missing: none, or a plan from before #28. */
    pointers: Schema.optionalKey(Schema.NonEmptyArray(Pointer)),
    /** Each task's whole job, and the plan's own. Missing: none, or a plan from before #28. */
    jobs: Schema.optionalKey(Schema.NonEmptyArray(Job)),
  }),
  /** `size`: the owner's own call; missing: the plan's. */
  Schema.TaggedStruct("PlanApproved", { size: Schema.optionalKey(Schema.Literals(["small", "full"])) }),
  /** The rule changes are written and their PR is open at `sha`. */
  Schema.TaggedStruct("ExamLanded", { pr: Pr, sha: Sha, files: Schema.NonEmptyArray(Text) }),
  /** The checks passed on the rule changes at `sha`, and a review of them against the plan's changes did too. */
  Schema.TaggedStruct("ExamReviewed", {
    sha: Sha,
    /** Points the reviewer marked `blocking: false`: shown, never failing the exam review. */
    advice: Schema.optionalKey(Schema.Array(Text)),
    /** The checks ran in the clean environment. The merge skips them at `sha` only when `covered` holds every check set then. Missing on older lanes. */
    clean: Schema.optionalKey(Schema.Literal(true)),
    /** What ran for this pass. Missing on older lanes, whose checks run again at the merge. */
    covered: Schema.optionalKey(Covered),
  }),
  /** The owner says yes to the rule changes. */
  Schema.TaggedStruct("ExamApproved", {}),
  /**
   * The rule changes go back to their writer: the owner's note, or the checks or CI that failed on them.
   * `findings`: set when a review of the rule changes failed, so the note's bullets are those findings.
   * `owner`: set when the owner asked for changes; a review's redo never has it.
   */
  Schema.TaggedStruct("ExamRedo", {
    note: Text,
    findings: Schema.optionalKey(Schema.NonEmptyArray(Text)),
    /** Points marked `blocking: false` on a failed exam review: shown with the findings. */
    advice: Schema.optionalKey(Schema.Array(Text)),
    owner: Schema.optionalKey(Schema.Literal(true)),
  }),
  /** The owner drops these listed rule changes, with why: the writer writes only the rest again. */
  Schema.TaggedStruct("ExamCut", { note: Text, drop: Schema.NonEmptyArray(Text) }),
  /** Code took main into the rule changes' PR, cleanly, as `sha`: the rule files are unchanged. Before their review, or after the owner's yes. */
  Schema.TaggedStruct("ExamCaughtUp", { sha: Sha }),
  /** The rule changes are on main. */
  Schema.TaggedStruct("ExamMerged", { sha: Sha }),
  /**
   * The test writer's commit on the default branch, saved on the lane: its new files, and each test's result there.
   * `found`: the surprises, each a question for the owner; missing when every test did as its property says.
   * `held`: in a split plan, which of `files` are not at `sha` but wait for their task (its number, from 1), as they are at
   * `from`, the commit with every test, which ran. Missing: none are held, as on every lane from before issue #171.
   */
  Schema.TaggedStruct("TestsWritten", {
    sha: Sha,
    files: Schema.Array(Text),
    checked: Schema.Array(Checked),
    found: Schema.optionalKey(Schema.NonEmptyArray(Found)),
    held: Schema.optionalKey(
      Schema.Struct({
        from: Sha,
        tasks: Schema.NonEmptyArray(Schema.Struct({ task: Schema.Int.pipe(Schema.check(Schema.isGreaterThan(1))), files: Schema.NonEmptyArray(Text) })),
      }),
    ),
  }),
  /**
   * Code put the next task's held tests on the lane, exactly as written, as `sha`. `kept`: the paths where another file was
   * already, from the default branch or a round the owner accepted: that file stays, and the task's builder adds the
   * writer's test beside it.
   */
  Schema.TaggedStruct("TestsGiven", { sha: Sha, files: Schema.Array(Text), kept: Schema.optionalKey(Schema.NonEmptyArray(Text)) }),
  /** The owner takes the tests as they are, surprises and all. */
  Schema.TaggedStruct("TestsOk", {}),
  /** The owner sends the tests back to the writer, with what to change. */
  Schema.TaggedStruct("TestsRedo", { note: Text }),
  /**
   * The writer's tests, committed at `sha`, crashed or failed to load for another reason than missing code.
   * `output`: the run's text.
   */
  Schema.TaggedStruct("TestsBroke", { sha: Sha, files: Schema.Array(Text), output: Text }),
  /** The mutation step at `sha`: what Stryker made and ran, and each mutant that lived and is not answered yet. */
  Schema.TaggedStruct("Mutated", {
    sha: Sha,
    found: Schema.Int,
    ran: Schema.Int,
    killed: Schema.Int,
    compileErrors: Schema.Int,
    /** Mutants that lived and were already answered `noise` or allowed to live: not asked again. */
    known: Schema.Int,
    survived: Schema.Array(SurvivedSchema),
  }),
  /**
   * The writer answered the mutants: its tests, committed and each seen to kill its mutant, saved as `sha`; the ones it
   * says no test can tell apart (`cannot`, the owner says) and the ones only a detail tells apart (`noise`, rated).
   */
  Schema.TaggedStruct("MutantsAnswered", {
    sha: Sha,
    files: Schema.Array(Text),
    killed: Schema.Array(Text),
    cannot: Schema.Array(Lives),
    noise: Schema.Array(Lives),
  }),
  /** A new test did not kill its mutant, or failed on the code as it is: back to the writer with these. */
  Schema.TaggedStruct("MutantsMissed", { mutants: Schema.NonEmptyArray(Text) }),
  /** The owner lets the `cannot` mutants live. */
  Schema.TaggedStruct("MutantsLive", {}),
  /** The owner wants tests for them after all: back to the writer with the note. */
  Schema.TaggedStruct("MutantsRedo", { note: Text }),
  /** The owner wants another plan: asked at the plan, or while its rule changes' PR waits on them. */
  Schema.TaggedStruct("PlanChangesAsked", { note: Text }),
  /** One task of a split plan is built and pushed to the lane's branch; the next task's builder starts from it. */
  Schema.TaggedStruct("TaskBuilt", {
    deviations: Schema.optionalKey(Schema.Array(Text)),
    notes: Schema.optionalKey(Schema.Array(Text)),
    touched: Schema.optionalKey(Touched),
  }),
  /**
   * The last build is saved on the lane. `summary`: the builder's, for the PR's text. `pr`: only on lanes from before
   * Publish, which opened the PR here.
   */
  Schema.TaggedStruct("Built", {
    pr: Schema.optionalKey(Pr),
    summary: Schema.optionalKey(Text),
    deviations: Schema.optionalKey(Schema.Array(Text)),
    notes: Schema.optionalKey(Schema.Array(Text)),
    touched: Schema.optionalKey(Touched),
  }),
  /** Code pushed the reviewed lane and opened its PR (or found the one already open). */
  Schema.TaggedStruct("Published", { pr: Pr }),
  /** Code merged the default branch into the lane, cleanly, and saved it as `sha`. */
  Schema.TaggedStruct("CaughtUp", { sha: Sha }),
  /** Merging the default branch into the PR conflicts in these files. */
  Schema.TaggedStruct("MainConflicts", { files: Schema.NonEmptyArray(Text) }),
  /** The default branch moved and is not in the PR, or it has new checks or a new install now: catch up and check again. */
  Schema.TaggedStruct("MainMoved", {}),
  /**
   * The branch `from` that the lane built on merged into the default branch with its PR `pr`, so the lane builds on the
   * default branch now. `held`: the last commit of the old base that the lane holds, the merge base of the first
   * catch-up. Only code keeps it, on that proof (work.ts, `followBase`).
   */
  Schema.TaggedStruct("BaseMoved", { from: Text, pr: Pr, held: Sha }),
  /** `retried`, here and below: the checks that needed a second run. Left out when none did, and on older lanes. */
  Schema.TaggedStruct("ChecksPassed", {
    sha: Sha,
    retried: Schema.optionalKey(Schema.NonEmptyArray(Text)),
    /** The checks ran in the clean environment. The merge skips them at `sha` only when `covered` holds every check set then. Missing on older lanes. */
    clean: Schema.optionalKey(Schema.Literal(true)),
    /** What ran for this pass. Missing on older lanes, whose checks run again at the merge. */
    covered: Schema.optionalKey(Covered),
  }),
  Schema.TaggedStruct("ChecksFailed", { sha: Sha, output: Text, retried: Schema.optionalKey(Schema.NonEmptyArray(Text)) }),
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
    /** Findings that do not block (review.ts, `blocks`): shown, never failing the review. */
    advice: Schema.optionalKey(Schema.Array(Text)),
    /** Findings that say one of the owner's decisions is wrong, both sides: the owner says which stands. */
    disputes: Schema.optionalKey(Schema.NonEmptyArray(Text)),
    /** What the reviewer did not look at, and why. */
    skipped: Schema.optionalKey(Schema.Array(Text)),
    /** What the brief or the repo's notes left unclear to the reviewer, and what it did (tea's `gaps`). */
    gaps: Schema.optionalKey(Schema.Array(Text)),
    /** Every finding on the sheet, each under its id (findings.ts). Missing: none, or an event from before issue #33. */
    raised: Schema.optionalKey(Schema.Array(Raised)),
  }),
  /**
   * `findings`: what must change. `rows`: the review's grade on each line it could see, every verdict kept. `found`:
   * only on events from before issue #93, which replay needs: what has to be true for each finding no line covers, each
   * a line of its own (criteria.ts, `withFound`). A review now adds no line.
   */
  Schema.TaggedStruct("ReviewFailed", {
    sha: Sha,
    findings: Schema.NonEmptyArray(Text),
    /** One per finding, in the order of `findings`: whether it breaks a normal run. Missing: not said. */
    breaks: Schema.optionalKey(Schema.Array(Schema.Boolean)),
    rows: Schema.optionalKey(Schema.Array(Schema.Struct({ id: CriterionId, version: Schema.Int, grade: Schema.Literals(["pass", "fail"]) }))),
    found: Schema.optionalKey(Schema.Array(Text)),
    /** Older records allocated from the live list. Later judgments refer to those exact ids. */
    foundIds: Schema.optionalKey(Schema.Literal("lane")),
    /** Findings that do not block (review.ts, `blocks`): shown with the findings that do. */
    advice: Schema.optionalKey(Schema.Array(Text)),
    disputes: Schema.optionalKey(Schema.NonEmptyArray(Text)),
    skipped: Schema.optionalKey(Schema.Array(Text)),
    gaps: Schema.optionalKey(Schema.Array(Text)),
    /** Every finding on the sheet, each under its id (findings.ts). Missing: none, or an event from before issue #33. */
    raised: Schema.optionalKey(Schema.Array(Raised)),
  }),
  /** The owner kept the decisions a review questioned: the review's own outcome goes on. */
  Schema.TaggedStruct("DecisionKept", {}),
  /** The owner sided with the review against a decision: `note` is the new decision, and the work is fixed to it. */
  Schema.TaggedStruct("DecisionChanged", { note: Text }),
  Schema.TaggedStruct("Fixed", {
    summary: Schema.optionalKey(Text),
    deviations: Schema.optionalKey(Schema.Array(Text)),
    notes: Schema.optionalKey(Schema.Array(Text)),
    touched: Schema.optionalKey(Touched),
  }),
  /** The owner takes the builder's version of the test writer's files. */
  Schema.TaggedStruct("TouchedOk", {}),
  /** The owner sends the change to the test writer's files back, with why. */
  Schema.TaggedStruct("TouchedRedo", { note: Text }),
  /** Code put those files back as they were before the round, on top of its work, as `sha`. */
  Schema.TaggedStruct("FilesPutBack", { sha: Sha }),
  Schema.TaggedStruct("HeadMoved", { sha: Sha }),
  /**
   * Code gave the work's draft decision record its PR's number, in one commit `sha` on top of `from`, the lane's head.
   * Nothing else changed, so what passed at `from` stands at `sha`.
   */
  Schema.TaggedStruct("RecordNamed", { from: Sha, sha: Sha }),
  /**
   * The owner must say yes before this merges, for these reasons: it touches files CODEOWNERS gives to others, or files
   * that judge the work (exam.ts).
   */
  Schema.TaggedStruct("MergeAsked", { reasons: Schema.NonEmptyArray(Text) }),
  Schema.TaggedStruct("ShipApproved", {}),
  Schema.TaggedStruct("Merged", { sha: Sha }),
  Schema.TaggedStruct("Stuck", { reason: Text }),
  /**
   * The builder committed nothing on top of the lane: what it found is already built. `says`: its words. Only the first
   * task's builder records it now (work.ts, `built`); on older lanes any task's may have. The lane parks and asks the owner whether to go on with the work as it is (tea's `no_change` ask, stages/pipeline/machine.ts:878).
   */
  Schema.TaggedStruct("BuiltNothing", { says: Text }),
  /** The owner says go on with the work as it is, after BuiltNothing: the build counts as done, and code's checks still run (tea machine.ts:887). */
  Schema.TaggedStruct("WentOn", {}),
  /** `recheck`: the person fixed what was outside the PR (main, a check), or finished a parked build by hand; run the checks again before anything else. From Build it counts the build as done. */
  Schema.TaggedStruct("Resumed", { recheck: Schema.optionalKey(Schema.Boolean) }),
  /** The owner takes the work as it is, at a stop where a review failed and the checks had passed. */
  Schema.TaggedStruct("TakenAsIs", {}),
  /** The owner cuts the scope at a stop: `drop` leaves the done-when list, and the rest gets one fix round. */
  Schema.TaggedStruct("ScopeCut", { note: Text, drop: Schema.optionalKey(Schema.Array(CriterionId)) }),
  /** The owner ends the lane at any step before it is done, and says why. `keepIssue`: the issue stays open for a new lane. */
  Schema.TaggedStruct("ClosedByOwner", { why: Text, keepIssue: Schema.optionalKey(Schema.Boolean) }),
  /** The owner started a new lane on an issue whose last lane was closed with `keepIssue`. Only `start` (work.ts) keeps it. */
  Schema.TaggedStruct("Restarted", {}),
  /**
   * The lane's branch, kept at its start when GitHub has branches of earlier lanes on the issue, or when the lane builds
   * on another branch than the default one. Only `start`
   * (work.ts) keeps it, before any other step. `from`: the commit the lane continues from, and that branch's open PR;
   * missing: the lane starts fresh. `base`: the branch the lane builds on and merges into, and its tip at the start;
   * missing: the default branch.
   */
  Schema.TaggedStruct("Started", {
    branch: Text,
    from: Schema.optionalKey(Schema.Struct({ sha: Sha, pr: Schema.NullOr(Pr) })),
    base: Schema.optionalKey(Schema.Struct({ branch: Text, sha: Sha })),
  }),
]);
export type Event = typeof Event.Type;
export type EventTag = Event["_tag"];

/** The unmerged work a lane continues: the branch, its last commit at the start, and the PR that was open from it. */
export type Continued = { readonly branch: string; readonly sha: string; readonly pr: number | null };

/**
 * What a lane carries once triage and the plan are done. `deviations`: where the builders and fixers left the plan,
 * oldest first. `tasks`: the plan's split, empty when it is built as one.
 */
export type Brief = {
  readonly nextCriterionId: number;
  readonly criteria: Criteria;
  readonly plan: string;
  readonly tasks: ReadonlyArray<LaneTask>;
  readonly deviations: ReadonlyArray<string>;
  /**
   * What the builders and fixers left undone, disputed, or found unclear (tea's `left`, `disputed`, `gaps`), labelled,
   * oldest first; and what code did on the owner's send-back (FilesPutBack). Missing: none.
   */
  readonly notes?: ReadonlyArray<string>;
  readonly properties: ReadonlyArray<Property>;
  /** The names a `new` property's test compiles against; null when the plan gives none. */
  readonly api: string | null;
  /** The new decision record the work adds, as its draft path. Missing: none. */
  readonly record?: string;
  /** Places worth reading. Missing: none (a lane planned before #28). */
  readonly pointers?: ReadonlyArray<Pointer>;
  /** Each task's whole job, and the plan's own. Missing: none (a lane planned before #28). */
  readonly jobs?: ReadonlyArray<Job>;
  /**
   * The test writer's commit, which the first build starts from, and its files that are on the lane now (a later task's
   * may still be held); null when no tests were written first.
   */
  readonly tests: { readonly sha: string; readonly files: ReadonlyArray<string> } | null;
  /** The issue is small: no test writer and no mutation step; the builder and fixer write the tests. */
  readonly small?: true;
  /** The work the lane continues, which its first build starts from. Missing: it starts from its base. */
  readonly continues?: Continued;
};

/** Times the rule changes may go back to their writer before a person looks. */
export const EXAM_TRIES = 3;

/** Times a writer's tests may miss their mutants before a person looks. */
export const MUTANT_TRIES = 2;

/** Times a writer's tests that did not run may go back to the writer before a person looks (tea: routes.ts:271, once). */
export const TESTS_TRIES = 1;

/** The brief with a build's or fix's deviations and notes added, each to its own list. Pure. */
const noted = (brief: Brief, said: { readonly deviations?: ReadonlyArray<string>; readonly notes?: ReadonlyArray<string> }): Brief => ({
  ...brief,
  deviations: [...brief.deviations, ...(said.deviations ?? [])],
  ...(said.notes?.length ? { notes: [...(brief.notes ?? []), ...said.notes] } : {}),
});

/** How many builds the plan takes: one per task, or one for the whole plan. */
export const buildsOf = (brief: Pick<Brief, "tasks">): number => Math.max(1, brief.tasks.length);

/**
 * How much was open after each failed check or review, oldest first, with where it came from: the stall rule reads it.
 * A check or CI that fails counts 1; a review counts its failed rows and findings; a conflict with main counts 1.
 */
export type Open = { readonly from: Fault["from"]; readonly open: number };
export type Opens = ReadonlyArray<Open>;

/**
 * The stall rule, çırak's own (decision 0003): fixing goes on while what is open keeps reaching a new lowest. It stops
 * when the last two rounds from the same place (checks, review or main) both failed to go below the lowest before them.
 * Pure.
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
const openOf = (problem: Fault): number => (problem.from === "review" ? problem.findings.length : 1);

/** What a check, CI, a review or a merge found wrong. */
export type Fault =
  | { readonly from: "checks"; readonly output: string }
  | { readonly from: "ci"; readonly output: string }
  /**
   * `ids`: each finding's id, in the order of `findings`; null for a line that is not a review's finding. Missing: the
   * review is from before issue #33. `tests`: the test writer's tests for these findings, on the lane, which the fix
   * makes pass and does not change (tea).
   */
  | {
      readonly from: "review";
      readonly findings: ReadonlyArray<string>;
      readonly ids?: ReadonlyArray<string | null>;
      readonly tests?: { readonly sha: string; readonly files: ReadonlyArray<string> };
    }
  | { readonly from: "main"; readonly files: ReadonlyArray<string> };

/** Why a fix round was started. */
export type Problem =
  | Fault
  /**
   * The owner sent back a change to the test writer's files, and code put `files` back. `last`: what the stopped round
   * was fixing; null after a build.
   */
  | { readonly from: "owner"; readonly note: string; readonly files: ReadonlyArray<string>; readonly last: Problem | null };

/** A question triage asked, and the owner's answer. */
export type QA = { readonly question: string; readonly answer: string };

export type Lane =
  /** `answers`: what the owner already answered for triage, oldest first. */
  /** `started`: its branch was chosen at the start (Started), which is taken only once. `continues`, here and on to the plan's yes: as on the brief. */
  | { readonly _tag: "Triage"; readonly answers: ReadonlyArray<QA>; readonly started?: true; readonly continues?: Continued }
  | { readonly _tag: "AwaitAnswer"; readonly question: string; readonly options: ReadonlyArray<string>; readonly answers: ReadonlyArray<QA>; readonly continues?: Continued }
  | { readonly _tag: "Plan"; readonly criteria: Criteria; readonly nextCriterionId: number; readonly note: string | null; readonly continues?: Continued }
  | {
      readonly _tag: "AwaitPlanOk";
      readonly nextCriterionId: number;
      readonly criteria: Criteria;
      readonly plan: string;
      readonly tasks: ReadonlyArray<Task>;
      readonly properties: ReadonlyArray<Property>;
      readonly api: string | null;
      readonly exam: ReadonlyArray<ExamChange>;
      readonly record?: string;
      readonly pointers: ReadonlyArray<Pointer>;
      readonly jobs: ReadonlyArray<Job>;
      readonly size?: Size;
      readonly continues?: Continued;
    }
  /** The rule changes, written by a lean writer and landed in their own PR. `redo`: their PR, sent back with why. */
  | ({ readonly _tag: "Exam"; readonly redo: { readonly note: string; readonly pr: number; readonly sha: string } | null } & Examining)
  /** Code checks the rule changes' PR at `sha`, and reviews it against the plan's changes, before the owner reads it. */
  | ({ readonly _tag: "ExamReview"; readonly pr: number; readonly sha: string; readonly files: ReadonlyArray<string> } & Examining)
  /** The rule changes' PR at `sha` passed its checks and review, and waits on the owner's yes. */
  | ({ readonly _tag: "AwaitExamOk"; readonly pr: number; readonly sha: string; readonly files: ReadonlyArray<string> } & Examining)
  /** The owner said yes: code checks the rule changes' PR, waits on its CI, and merges it. */
  | ({ readonly _tag: "ExamMerge"; readonly pr: number; readonly sha: string; readonly files: ReadonlyArray<string> } & Examining)
  /** `redo`: the owner sent the last tests back, with why. `tries`: broken-run send-backs so far (missing reads as 0). */
  | { readonly _tag: "Tests"; readonly brief: Brief; readonly redo: { readonly note: string; readonly sha: string; readonly files: ReadonlyArray<string> } | null; readonly tries?: number }
  /**
   * The tests at `sha` surprised: the owner takes them or sends them back. `fixing`: the fix round they were written for,
   * when they test a review's findings; null for the tests written first. `held`: the later tasks' tests, not at `sha`.
   */
  | {
      readonly _tag: "AwaitTestsOk";
      readonly brief: Brief;
      readonly sha: string;
      readonly files: ReadonlyArray<string>;
      readonly found: ReadonlyArray<Found>;
      readonly fixing: Fixing | null;
      readonly held?: HeldTests;
    }
  /**
   * A review failed, and the builder cannot add a test (tea, routes.ts:332): the test writer writes one per finding on
   * the lane's head first, then `fixing` runs. `redo`: the owner sent its last tests back, with why.
   * `tries`: broken-run send-backs so far (missing reads as 0).
   */
  | {
      readonly _tag: "TestFindings";
      readonly fixing: Fixing;
      readonly redo: { readonly note: string; readonly sha: string; readonly files: ReadonlyArray<string> } | null;
      readonly tries?: number;
    }
  /** The task before passed its review: code puts the tests held for `task` on the lane, then its build starts. */
  | { readonly _tag: "GiveTests"; readonly brief: Brief; readonly task: number; readonly held: Held }
  /** `task`: which build this is, from 0, below `buildsOf(brief)`. */
  | { readonly _tag: "Build"; readonly brief: Brief; readonly task: number }
  /** `pr`: null until Publish opens it. `task`: the task whose review this loop works toward, or null for the last review over every line. */
  /** `taken`: the commit the owner took as it is. Passing checks there skip mutation and review. */
  | ({ readonly _tag: "Check"; readonly taken?: string } & Looping)
  | ({ readonly _tag: "Mutate"; readonly sha: string } & Looping)
  /** `note`: why the writer's last answers were sent back, if they were. */
  | ({ readonly _tag: "AnswerMutants"; readonly sha: string; readonly survived: ReadonlyArray<Survived>; readonly tries: number; readonly note: string | null } & Looping)
  /** The writer says no test can tell these apart, at `sha`: the owner lets them live, or asks for tests. */
  | ({ readonly _tag: "AwaitMutantsOk"; readonly sha: string; readonly moved: boolean; readonly cannot: ReadonlyArray<Lives>; readonly survived: ReadonlyArray<Survived> } & Looping)
  | ({ readonly _tag: "Review"; readonly sha: string } & Looping)
  /** `cut`: the owner cut the scope for this round, so there may be nothing left to change. */
  | ({ readonly _tag: "Fix"; readonly problem: Problem; readonly cut?: true } & Looping)
  /** Checks and review passed at `sha` (or the owner took it as it is), on this machine: code pushes it and opens the PR. */
  | ({ readonly _tag: "Publish" } & Omit<Shipping, "pr">)
  /** `judged`: what the passing review graded, at `sha`. `approved`: the owner said yes to merging this head. */
  | ({ readonly _tag: "Ship"; readonly approved: boolean } & Shipping)
  /** `reasons`: why this merge needs the owner; empty when the repo asks before every merge. */
  | ({ readonly _tag: "AwaitShipOk"; readonly reasons: ReadonlyArray<string> } & Shipping)
  /**
   * A review says one of the owner's decisions is wrong (tea: the review's end waits on the owner's answer). `then`:
   * where the review's own verdict takes the lane if the decision stands. `review`, `findings` and `ids`: the review
   * round, to fix from if the owner sides with the review.
   */
  | {
      readonly _tag: "AwaitDecision";
      readonly disputes: ReadonlyArray<string>;
      readonly then: Lane;
      readonly review: Looping & { readonly sha: string };
      readonly findings: ReadonlyArray<string>;
      readonly ids?: ReadonlyArray<string | null>;
      readonly breaks: ReadonlyArray<boolean>;
    }
  /**
   * A build or fix changed `files`, which the test writer wrote: its work is kept on the lane, and the owner takes their
   * new version or sends it back. `from`: the lane's head before that round. `then`: where the yes takes the lane.
   * `problem`: what the round was fixing; null after a build.
   */
  | ({ readonly _tag: "AwaitTouchedOk" } & Touching)
  /** The owner sent it back: code puts `files` back as they were at `from`, then the fix round starts. */
  | ({ readonly _tag: "PutBack"; readonly note: string } & Touching)
  | { readonly _tag: "Done"; readonly pr: number; readonly sha: string }
  /** `keepIssue`: the owner kept the issue open, so a new lane can start on it. Missing: this end is final. */
  | { readonly _tag: "Closed"; readonly reason: string; readonly keepIssue?: true }
  /**
   * `goOn`: parked because the builder changed nothing; the owner may go on with the work as it is (WentOn). `stop`: set
   * only when the fix rounds are spent or fixing has stalled on failing work.
   */
  | { readonly _tag: "Parked"; readonly reason: string; readonly from: Resumable; readonly goOn?: true; readonly stop?: Stop };

/** One point still open at a stop, and whether it breaks a normal run; null: not said. */
export type Left = { readonly text: string; readonly breaks: boolean | null };

/**
 * What the owner chooses on when fixing is over. `mergeable`: a review stopped the lane, so the checks passed, at `sha`.
 * Only then may the owner take the work as it is.
 */
export type Stop = { readonly left: ReadonlyArray<Left> } & (
  | { readonly mergeable: true; readonly sha: string }
  | { readonly mergeable: false }
);

/** A fix round for a review's findings. */
export type Fixing = Extract<Lane, { _tag: "Fix" }> & { readonly problem: { readonly from: "review" } };

type CheckLane = Extract<Lane, { _tag: "Check" }>;

/** What a lane carries while a change to the test writer's files is judged and undone. */
type Touching = { readonly files: ReadonlyArray<string>; readonly from: string; readonly then: CheckLane; readonly problem: Problem | null };

/** What a lane carries through the rule changes: the brief, the changes, and how many times they went back. */
type Examining = { readonly brief: Brief; readonly changes: ReadonlyArray<ExamChange>; readonly tries: number };

/** After the plan's yes, or once the rule changes are on main: the tests first, or the build. Work a lane continues is built on at once. */
const toWork = (brief: Brief, rules: Rules): Lane =>
  rules.testsFirst && !brief.small && !brief.continues && brief.properties.length > 0 ? { _tag: "Tests", brief, redo: null } : { _tag: "Build", brief, task: 0 };

type HeldTests = NonNullable<Extract<Event, { _tag: "TestsWritten" }>["held"]>;

/** To the first build on the tests written first, with each later task's held tests kept on that task. Pure. */
const toFirstBuild = (brief: Brief, tests: { readonly sha: string; readonly files: ReadonlyArray<string> }, held: HeldTests | undefined): Lane => {
  const away = new Set(held?.tasks.flatMap((h) => h.files));
  const tasks = brief.tasks.map((task, i): LaneTask => {
    const mine = held?.tasks.find((h) => h.task === i + 1);
    return held && mine ? { ...task, held: { from: held.from, files: mine.files } } : task;
  });
  return { _tag: "Build", brief: { ...brief, tasks, tests: { sha: tests.sha, files: tests.files.filter((f) => !away.has(f)) } }, task: 0 };
};

/** To the build of `task`, through its held tests when it has any. Pure. */
const toBuild = (brief: Brief, task: number): Lane => {
  const held = brief.tasks[task]?.held;
  return held ? { _tag: "GiveTests", brief, task, held } : { _tag: "Build", brief, task };
};

/** The build of a task whose held tests are on the lane now, but for those another file kept off it. Pure. */
const withGiven = ({ brief, task, held }: Extract<Lane, { _tag: "GiveTests" }>, { files, kept }: Extract<Event, { _tag: "TestsGiven" }>): Lane => {
  const notes = (kept ?? []).map(
    (path) => `${path} was on the lane already when task ${task + 1} got its tests, so code kept that file. The test writer's own is at ${held.from}:${path}, and task ${task + 1}'s builder was told to add it, unchanged, in a new file.`,
  );
  return {
    _tag: "Build",
    brief: {
      ...noted(brief, { notes }),
      tasks: brief.tasks.map((t, i) => {
        if (i !== task) return t;
        const { held: _, ...given } = t;
        return kept ? { ...given, held: { from: held.from, files: kept } } : given;
      }),
      tests: brief.tests && { ...brief.tests, files: [...brief.tests.files, ...files] },
    },
    task,
  };
};

/** The rule changes back to their writer, until the tries run out. */
const examAgain = (lane: Examining & { readonly pr: number; readonly sha: string }, note: string): Lane => {
  const again: Resumable = { _tag: "Exam", brief: lane.brief, changes: lane.changes, tries: lane.tries + 1, redo: { note, pr: lane.pr, sha: lane.sha } };
  return again.tries >= EXAM_TRIES ? { _tag: "Parked", reason: `the rule changes went back to their writer ${again.tries} times: ${note}`, from: again } : again;
};

/** Why these rule changes cannot be dropped, or null when they can. Pure. */
export const examCutProblem = (changes: ReadonlyArray<ExamChange>, drop: ReadonlyArray<string>): string | null => {
  const listed = changes.map((c) => c.path);
  const unknown = drop.filter((path) => !listed.includes(path));
  if (unknown.length) return `${unknown.join(", ")}: not one of the listed rule changes (${listed.join(", ")})`;
  if (drop.length === 0) return `name the rule changes to drop, from ${listed.join(", ")}`;
  return null;
};

/**
 * The rule changes without the ones the owner dropped: the rest back to the writer, or on to the work when none is left.
 * Not a failed try, so `tries` stays. The plan's text still lists the dropped ones, so it opens with the owner's word.
 */
const examCut = (lane: Extract<Lane, { _tag: "AwaitExamOk" }>, { note, drop }: Extract<Event, { _tag: "ExamCut" }>, rules: Rules): Lane => {
  const dropped = `The owner dropped these rule changes: ${drop.join(", ")}.`;
  const brief: Brief = { ...lane.brief, plan: `**${dropped}** This replaces the list of rule changes below. The owner's note: ${note}\n\n${lane.brief.plan}` };
  const changes = lane.changes.filter((c) => !drop.includes(c.path));
  if (changes.length === 0) return toWork(brief, rules);
  const redo = { note: `${dropped} Write the others again without them. The owner's note: ${note}`, pr: lane.pr, sha: lane.sha };
  return { _tag: "Exam", brief, changes, tries: lane.tries, redo };
};

/**
 * What a lane carries from a passing review to the merge. `asIs`: no review passed; the owner took `sha` as it is, so
 * `judged` is empty.
 */
type Shipping = {
  readonly brief: Brief;
  readonly pr: number;
  readonly round: number;
  readonly opens: Opens;
  readonly sha: string;
  readonly judged: ReadonlyArray<Judged>;
  readonly asIs?: true;
};

/** To the merge: straight to Ship, or through the owner's yes when the repo asks before every merge. */
const toShip = (s: Shipping, rules: Rules): Lane => {
  const shipping: Shipping = { brief: s.brief, pr: s.pr, round: s.round, opens: s.opens, sha: s.sha, judged: s.judged, ...(s.asIs && { asIs: true }) };
  return rules.askBeforeShip ? { _tag: "AwaitShipOk", ...shipping, reasons: [] } : { _tag: "Ship", ...shipping, approved: false };
};

/** A lane a person can send back to work: any step that is not finished or already parked. */
export type Resumable = Exclude<Lane, { _tag: "Done" | "Closed" | "Parked" }>;
export type Step = Lane["_tag"];

export const start: Lane = { _tag: "Triage", answers: [] };

export type Rules = {
  /** Fix rounds before the lane stops and the owner chooses, as tea's `rounds_spent` (machine.ts:577). */
  readonly rounds: number;
  /** Ask a person before merging, even when checks and review pass. */
  readonly askBeforeShip: boolean;
  /** The repo has a test command, so a plan's properties get tests before the build. */
  readonly testsFirst: boolean;
  /** The mutation step runs after the checks pass. */
  readonly mutation: boolean;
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

/** Back to the checks, keeping the loop's count and history. An earlier yes to the work as it is ends here (`stillTaken`). */
const checkAgain = (lane: LoopFrom, brief: Brief = lane.brief): CheckLane => ({
  _tag: "Check",
  brief,
  pr: lane.pr,
  round: lane.round,
  opens: lane.opens,
  task: lane.task ?? null,
});

/** After a build or fix: the checks, or the owner first when it changed the test writer's files. */
const afterWork = (then: CheckLane, touched: Touched | undefined, problem: Problem | null): Lane =>
  touched === undefined ? then : { _tag: "AwaitTouchedOk", files: touched.files, from: touched.from, then, problem };

/**
 * The one fix round a send-back asks for, once the files are back. The owner just asked for it, so spent rounds or a
 * stall do not park it, and it adds nothing to the stall history. The note keeps an old deviation from reading as true.
 */
const afterPutBack = ({ files, note, then, problem }: Extract<Lane, { _tag: "PutBack" }>): Lane => ({
  _tag: "Fix",
  brief: noted(then.brief, {
    notes: [`The owner sent back the change to ${files.join(", ")}, and code restored what was there before it. An earlier deviation about that change no longer holds.`],
  }),
  pr: then.pr,
  round: then.round + 1,
  opens: then.opens,
  task: then.task,
  problem: { from: "owner", note, files, last: problem },
});

/** Back to the checks on the same commit, for a reason outside the work: the owner's yes to it as it is, if any, still holds. */
const stillTaken = (lane: LoopFrom & { readonly taken?: string; readonly asIs?: true; readonly sha?: string }): CheckLane => {
  const taken = lane.asIs ? lane.sha : lane.taken;
  return { ...checkAgain(lane), ...(taken !== undefined && { taken }) };
};

/**
 * The lane on a base that moved: back to the checks from any step after them, and from a fix of a conflict with the old
 * base, which is no conflict of this one. Any earlier step stays. Pure.
 */
const onMovedBase = (lane: Resumable): Resumable => {
  switch (lane._tag) {
    case "Mutate":
    case "AnswerMutants":
    case "AwaitMutantsOk":
    case "Review":
    case "AwaitShipOk":
    case "Ship":
      return stillTaken(lane);
    case "Publish":
      return stillTaken({ ...lane, pr: null });
    case "AwaitDecision":
      return checkAgain(lane.review);
    case "Fix":
      return lane.problem.from === "main" ? checkAgain(lane) : lane;
    default:
      return lane;
  }
};

/** The done-when ids a review judges: one task's, or every line when `task` is null. Pure. */
export const judgedIds = (brief: Pick<Brief, "criteria" | "tasks">, task: number | null): ReadonlyArray<string> =>
  task === null ? brief.criteria.map((c) => c.id) : (brief.tasks[task]?.criteria ?? []);

/** A stop on red checks or CI: one point, which breaks a normal run. */
const redStop = (what: string): Stop => ({ mergeable: false, left: [{ text: `${what} still fail`, breaks: true }] });

/** A stop on a failed review of `sha`, where the checks had passed. */
const reviewStop = (sha: string, findings: ReadonlyArray<string>, breaks: ReadonlyArray<boolean> = []): Stop => ({
  mergeable: true,
  sha,
  left: findings.map((text, i) => ({ text, breaks: breaks[i] ?? null })),
});

/**
 * A fix round for `problem`, or Parked when the rounds are spent or fixing has stalled. `stop`: what the owner then
 * chooses on; null for a conflict with main, which is not failing work, so a plain resume goes on.
 */
const fix = (lane: LoopFrom, problem: Fault, rules: Rules, stop: Stop | null): Lane => {
  const opens = [...lane.opens, { from: problem.from, open: openOf(problem) }];
  const fixing: Resumable = { _tag: "Fix", brief: lane.brief, pr: lane.pr, round: lane.round + 1, opens, task: lane.task ?? null, problem };
  const next: Resumable =
    rules.testsFirst && !lane.brief.small && fixing.problem.from === "review" ? { _tag: "TestFindings", fixing: { ...fixing, problem: fixing.problem }, redo: null } : fixing;
  const parked = (why: string, resume: string): Lane =>
    stop === null ? { _tag: "Parked", reason: `${why} ${resume}`, from: next } : { _tag: "Parked", reason: why, from: next, stop };
  if (fixing.round > rules.rounds)
    return parked(`rounds spent: the build and ${rules.rounds} ${rules.rounds === 1 ? "fix" : "fixes"}, and it still fails.`, "Resume for one more round, or close it.");
  if (stalled(opens)) {
    const counts = opens.filter((o) => o.from === problem.from).map((o) => o.open);
    const where = { review: "review", main: "merge with the base branch", checks: "checks", ci: "GitHub CI" }[problem.from];
    return parked(
      `fixing has stalled: the ${where} left ${counts.join(", ")} open over its rounds, with no new lowest in the last two.`,
      "Resume to give it one more round.",
    );
  }
  return next;
};

type Parked = Extract<Lane, { _tag: "Parked" }>;

/** The work on the lane taken as this build's, with no builder run: on to the checks a finished build reaches. */
const asBuilt = (lane: Extract<Lane, { _tag: "Build" }>, rules: Rules): Lane =>
  apply(lane, lane.task === buildsOf(lane.brief) - 1 ? { _tag: "Built" } : { _tag: "TaskBuilt" }, rules);

/** The fix round a stop holds back; null when the lane did not park at one. */
const heldFix = (lane: Parked): Extract<Lane, { _tag: "Fix" }> | null => {
  if (lane.stop === undefined) return null;
  return lane.from._tag === "TestFindings" ? lane.from.fixing : lane.from._tag === "Fix" ? lane.from : null;
};

/** The plan's tasks no builder has started, at a stop on an earlier task's work, with each one's number from 1. Pure. */
export const unbuiltOf = (lane: Parked): ReadonlyArray<{ readonly n: number; readonly title: string }> => {
  const held = heldFix(lane);
  if (held === null || held.task === null) return [];
  const from = held.task + 1;
  return held.brief.tasks.slice(from).map((t, i) => ({ n: from + i + 1, title: t.title }));
};

/** Why these done-when lines cannot be cut at this stop, or null when they can. Pure. */
export const cutProblem = (lane: Parked, drop: ReadonlyArray<string>): string | null => {
  const held = heldFix(lane);
  if (held === null) return "the scope can be cut only when the fix rounds are spent or fixing has stalled";
  const ids = held.brief.criteria.map((c) => c.id);
  const unknown = drop.filter((id) => !ids.includes(id));
  if (unknown.length) return `${unknown.join(", ")}: not one of the done-when ids (${ids.join(", ")})`;
  if (ids.every((id) => drop.includes(id))) return "that drops every done-when line; close the lane instead";
  return null;
};

/**
 * The brief without the dropped lines. A task not built yet that loses all its lines goes too, with its names, its held
 * tests and its Properties; the Properties of the tasks after it follow their task's new number. Each task with a new
 * number keeps the one the plan gave it, also after a second cut. Pure.
 */
const withoutLines = (brief: Brief, drop: ReadonlyArray<string>, task: number | null): Brief => {
  const left = brief.tasks.flatMap((t, i) => {
    const criteria = t.criteria.filter((id) => !drop.includes(id));
    const unbuilt = task !== null && i > task;
    return unbuilt && t.criteria.length > 0 && criteria.length === 0 ? [] : [{ was: i + 1, task: { ...t, criteria } }];
  });
  const tasks = left.map(({ was, task: t }, i): LaneTask => (was === i + 1 ? t : { ...t, planned: t.planned ?? was }));
  return {
    ...brief,
    criteria: brief.criteria.filter((c) => !drop.includes(c.id)),
    tasks,
    // One list for all tasks, from before issue #191, names no task, so it stays whole.
    api: apiOf(brief.tasks) === null ? brief.api : apiOf(tasks),
    properties: brief.properties.flatMap((p) => {
      if (p.task === undefined) return [p];
      const now = left.findIndex((l) => l.was === p.task);
      return now === -1 ? [] : [{ ...p, task: now + 1 }];
    }),
  };
};

/** The fix round, with the test writer's tests for its findings. Pure. */
const withTests = (fixing: Fixing, tests: { readonly sha: string; readonly files: ReadonlyArray<string> }): Lane => ({
  ...fixing,
  problem: { ...fixing.problem, tests },
});

/**
 * A writer's tests crashed or failed to load: send them back with the run's text, up to TESTS_TRIES, then park.
 * Resume returns `from` as parked (tries still past the limit), so one more broken run parks again.
 */
const testsBroke = (
  lane: Extract<Lane, { _tag: "Tests" | "TestFindings" }>,
  event: Extract<Event, { _tag: "TestsBroke" }>,
): Lane => {
  const again = {
    ...lane,
    tries: (lane.tries ?? 0) + 1,
    redo: {
      note: `Your tests did not run and must be fixed.\n\n${event.output}`,
      sha: event.sha,
      files: [...event.files],
    },
  };
  return again.tries > TESTS_TRIES
    ? {
        _tag: "Parked",
        reason: `the writer's tests failed to run ${again.tries} times: ${event.output}. Resume for one more try.`,
        from: again,
      }
    : again;
};

/** The ids of a review's blocking findings, in the order of its `findings`; none on an event from before ids. Pure. */
const blockingIds = (event: Extract<Event, { _tag: "ReviewPassed" | "ReviewFailed" }>): { readonly ids?: ReadonlyArray<string> } =>
  event.raised === undefined ? {} : { ids: event.raised.filter((r) => r.role === "blocks").map((r) => r.id) };

/** An old review's findings no line covers (`found`), as lines of their own; under the task under review, when there is one (tea). Pure. */
const withFoundIn = (brief: Brief, found: ReadonlyArray<string>, task: number | null, first: number): Brief => {
  const criteria = withFound(brief.criteria, found, first);
  const added = criteria.slice(brief.criteria.length).map((c) => c.id);
  const updated = { ...brief, criteria, nextCriterionId: Math.max(brief.nextCriterionId, first + added.length) };
  if (task === null || added.length === 0) return updated;
  return { ...updated, tasks: brief.tasks.map((t, i) => (i === task ? { ...t, criteria: [...t.criteria, ...added] } : t)) };
};

const isResumable = (lane: Lane): lane is Resumable =>
  lane._tag !== "Done" && lane._tag !== "Closed" && lane._tag !== "Parked";

/** Moves a lane by one event, or refuses it. */
export const apply = (lane: Lane, event: Event, rules: Rules): Lane => transition(lane, event, rules, false);

/** Replay the allocator used when a finding was recorded. Never rewrite a saved judgment. */
export const replay = (lane: Lane, event: Event, rules: Rules): Lane =>
  transition(lane, event, rules, event._tag === "ReviewFailed" && event.foundIds === undefined);

const transition = (lane: Lane, event: Event, rules: Rules, legacyFoundIds: boolean): Lane => {
  const refuse = (): never => {
    throw new Refused(lane._tag, event._tag);
  };

  if (event._tag === "Stuck") {
    return isResumable(lane) ? { _tag: "Parked", reason: event.reason, from: lane } : refuse();
  }
  if (event._tag === "ClosedByOwner") {
    return lane._tag === "Done" || lane._tag === "Closed"
      ? refuse()
      : { _tag: "Closed", reason: `closed by the owner: ${event.why}`, ...(event.keepIssue && { keepIssue: true }) };
  }
  if (event._tag === "BaseMoved") {
    if (lane._tag === "Parked") return { ...lane, from: onMovedBase(lane.from) };
    return isResumable(lane) ? onMovedBase(lane) : refuse();
  }

  switch (lane._tag) {
    case "Triage":
      if (event._tag === "Started")
        return lane.started || lane.answers.length > 0
          ? refuse()
          : { ...lane, started: true, ...(event.from && { continues: { branch: event.branch, sha: event.from.sha, pr: event.from.pr } }) };
      if (event._tag === "Triaged")
        return { _tag: "Plan", criteria: criteriaOf(event.doneWhen), nextCriterionId: event.doneWhen.length + 1, note: null, ...(lane.continues && { continues: lane.continues }) };
      if (event._tag === "NotActionable") return { _tag: "Closed", reason: event.reason };
      if (event._tag === "Asked") return { _tag: "AwaitAnswer", question: event.question, options: event.options ?? [], answers: lane.answers, ...(lane.continues && { continues: lane.continues }) };
      return refuse();
    case "AwaitAnswer":
      return event._tag === "Answered"
        ? { _tag: "Triage", answers: [...lane.answers, { question: lane.question, answer: event.answer }], ...(lane.continues && { continues: lane.continues }) }
        : refuse();
    case "Plan":
      return event._tag === "Planned"
        ? {
            _tag: "AwaitPlanOk",
            criteria: event.criteria ?? lane.criteria,
            nextCriterionId: nextOf(event.criteria ?? [], lane.nextCriterionId),
            plan: event.plan,
            tasks: event.tasks ?? [],
            properties: event.properties ?? [],
            api: event.api ?? null,
            exam: event.exam ?? [],
            pointers: event.pointers ?? [],
            jobs: event.jobs ?? [],
            ...(event.record !== undefined && { record: event.record }),
            ...(event.size && { size: event.size }),
            ...(lane.continues && { continues: lane.continues }),
          }
        : refuse();
    case "AwaitPlanOk":
      if (event._tag === "PlanApproved") {
        const planned = lane.size?.small === true;
        const small = event.size === undefined ? planned : event.size === "small";
        if (small && smallProblems(lane).length > 0) return refuse();
        const brief: Brief = {
          criteria: lane.criteria,
          nextCriterionId: lane.nextCriterionId,
          // The plan's text opens with the planner's size, so say when the owner's word replaced it.
          plan: small === planned ? lane.plan : `**The owner changed the size to ${small ? "small" : "full"}.** This replaces the size below.\n\n${lane.plan}`,
          tasks: lane.tasks,
          deviations: [],
          properties: lane.properties,
          api: lane.api,
          pointers: lane.pointers,
          jobs: lane.jobs,
          tests: null,
          ...(lane.record !== undefined && { record: lane.record }),
          ...(small && { small: true }),
          ...(lane.continues && { continues: lane.continues }),
        };
        return lane.exam.length > 0 ? { _tag: "Exam", brief, changes: lane.exam, tries: 0, redo: null } : toWork(brief, rules);
      }
      if (event._tag === "PlanChangesAsked")
        return { _tag: "Plan", criteria: lane.criteria, nextCriterionId: lane.nextCriterionId, note: event.note, ...(lane.continues && { continues: lane.continues }) };
      return refuse();
    case "Exam":
      return event._tag === "ExamLanded"
        ? { _tag: "ExamReview", brief: lane.brief, changes: lane.changes, tries: lane.tries, pr: event.pr, sha: event.sha, files: event.files }
        : refuse();
    case "ExamReview":
      if (event._tag === "ExamReviewed" && event.sha === lane.sha) return { ...lane, _tag: "AwaitExamOk" };
      if (event._tag === "ExamCaughtUp") return { ...lane, sha: event.sha };
      if (event._tag === "ExamRedo") return examAgain(lane, event.note);
      return refuse();
    case "AwaitExamOk":
      if (event._tag === "ExamApproved") return { ...lane, _tag: "ExamMerge" };
      if (event._tag === "ExamRedo") return examAgain(lane, event.note);
      if (event._tag === "ExamCut" && examCutProblem(lane.changes, event.drop) === null) return examCut(lane, event, rules);
      if (event._tag === "PlanChangesAsked")
        return {
          _tag: "Plan",
          criteria: lane.brief.criteria,
          nextCriterionId: lane.brief.nextCriterionId,
          note: event.note,
          ...(lane.brief.continues && { continues: lane.brief.continues }),
        };
      return refuse();
    case "ExamMerge":
      if (event._tag === "ExamCaughtUp") return { ...lane, sha: event.sha };
      if (event._tag === "ExamRedo") return examAgain(lane, event.note);
      if (event._tag === "ExamMerged") return toWork(lane.brief, rules);
      return refuse();
    case "Tests": {
      if (event._tag === "TestsBroke") return testsBroke(lane, event);
      if (event._tag !== "TestsWritten") return refuse();
      const tests = { sha: event.sha, files: event.files };
      return event.found
        ? { _tag: "AwaitTestsOk", brief: lane.brief, ...tests, found: event.found, fixing: null, ...(event.held && { held: event.held }) }
        : toFirstBuild(lane.brief, tests, event.held);
    }
    case "AwaitTestsOk": {
      const tests = { sha: lane.sha, files: lane.files };
      // A redo writes from the commit that has every test, the held ones too.
      const redo = event._tag === "TestsRedo" ? { note: event.note, ...tests, sha: lane.held?.from ?? lane.sha } : null;
      if (lane.fixing !== null) {
        if (event._tag === "TestsOk") return withTests(lane.fixing, tests);
        // Owner redo starts the try count again from 0.
        if (redo !== null) return { _tag: "TestFindings", fixing: lane.fixing, redo, tries: 0 };
        return refuse();
      }
      if (event._tag === "TestsOk") return toFirstBuild(lane.brief, tests, lane.held);
      if (redo !== null) return { _tag: "Tests", brief: lane.brief, redo, tries: 0 };
      return refuse();
    }
    case "TestFindings": {
      if (event._tag === "TestsBroke") return testsBroke(lane, event);
      if (event._tag !== "TestsWritten") return refuse();
      const tests = { sha: event.sha, files: event.files };
      return event.found
        ? { _tag: "AwaitTestsOk", brief: lane.fixing.brief, ...tests, found: event.found, fixing: lane.fixing }
        : withTests(lane.fixing, tests);
    }
    case "GiveTests":
      return event._tag === "TestsGiven" ? withGiven(lane, event) : refuse();
    case "Build": {
      const last = lane.task === buildsOf(lane.brief) - 1;
      const split = lane.brief.tasks.length > 1;
      if (event._tag === "BuiltNothing")
        return {
          _tag: "Parked",
          reason: `the builder changed nothing this round: ${event.says}. Approve to go on with the work as it is (the checks still run), or resume for one more try.`,
          from: lane,
          goOn: true,
        };
      if (event._tag !== "Built" && event._tag !== "TaskBuilt") return refuse();
      // A build event may carry notes with no deviations (`said` leaves an empty list out): both go on the brief.
      const brief = noted(lane.brief, event);
      if (event._tag === "TaskBuilt" && !last) return afterWork({ _tag: "Check", brief, pr: null, round: 0, opens: [], task: lane.task }, event.touched, null);
      if (event._tag === "Built" && last)
        return afterWork({ _tag: "Check", brief, pr: event.pr ?? null, round: 0, opens: [], task: split ? lane.task : null }, event.touched, null);
      return refuse();
    }
    case "Check":
      if (event._tag === "ChecksPassed") {
        const { taken, ...loop } = lane;
        if (taken !== event.sha) return { ...loop, _tag: rules.mutation && !lane.brief.small ? "Mutate" : "Review", sha: event.sha };
        const shipping = { brief: lane.brief, round: lane.round, opens: lane.opens, sha: event.sha, judged: [], asIs: true } as const;
        return lane.pr === null ? { _tag: "Publish", ...shipping } : toShip({ ...shipping, pr: lane.pr }, rules);
      }
      if (event._tag === "ChecksFailed") return fix(lane, { from: "checks", output: event.output }, rules, redStop("the checks"));
      // Main merged in, cleanly: the work the owner took is still that work.
      if (event._tag === "CaughtUp") return lane.taken === undefined ? lane : { ...lane, taken: event.sha };
      if (event._tag === "MainConflicts") return fix(lane, { from: "main", files: event.files }, rules, null);
      // Someone pushed after the owner took the work as it is: that yes was not for this commit.
      if (event._tag === "HeadMoved" && lane.taken !== undefined) return checkAgain(lane);
      return refuse();
    case "Mutate":
      if (event._tag === "HeadMoved") return checkAgain(lane);
      if (event._tag !== "Mutated") return refuse();
      if (event.sha !== lane.sha) return checkAgain(lane);
      return event.survived.length === 0
        ? { ...lane, _tag: "Review" }
        : { ...lane, _tag: "AnswerMutants", survived: event.survived, tries: 0, note: null };
    case "AnswerMutants": {
      const { survived: _, tries: __, note: ___, ...loop } = lane;
      if (event._tag === "HeadMoved") return checkAgain(loop);
      if (event._tag === "MutantsMissed") {
        const again: Resumable = {
          ...lane,
          survived: lane.survived.filter((m) => event.mutants.includes(m.mutant)),
          tries: lane.tries + 1,
          note: `Your tests did not kill these, or failed on the code as it is: ${event.mutants.join(", ")}. Write them again.`,
        };
        return again.tries >= MUTANT_TRIES ? { _tag: "Parked", reason: `the writer's tests missed their mutants ${again.tries} times: ${event.mutants.join(", ")}. Approve to let them live, or resume for one more try.`, from: again } : again;
      }
      if (event._tag !== "MutantsAnswered") return refuse();
      const moved = event.sha !== lane.sha;
      if (event.cannot.length > 0)
        return { ...loop, _tag: "AwaitMutantsOk", sha: event.sha, moved, cannot: event.cannot, survived: lane.survived.filter((m) => event.cannot.some((c) => c.mutant === m.mutant)) };
      return moved ? checkAgain(loop) : { ...loop, _tag: "Review", sha: lane.sha };
    }
    case "AwaitMutantsOk": {
      const { moved, cannot: _, survived, ...loop } = lane;
      if (event._tag === "MutantsLive") return moved ? checkAgain(loop) : { ...loop, _tag: "Review" };
      if (event._tag === "MutantsRedo") return { ...loop, _tag: "AnswerMutants", survived, tries: 0, note: `The owner wants a test after all: ${event.note}` };
      return refuse();
    }
    case "Review": {
      if (event._tag === "HeadMoved") return checkAgain(lane);
      if (event._tag !== "ReviewPassed" && event._tag !== "ReviewFailed") return refuse();
      const after = (lane: Extract<Lane, { _tag: "Review" }>): Lane => {
        if (event._tag === "ReviewFailed") return fix(lane, { from: "review", findings: event.findings, ...blockingIds(event) }, rules, reviewStop(lane.sha, event.findings, event.breaks));
        if (event.sha !== lane.sha) return checkAgain(lane);
        if (lane.task !== null)
          return lane.task < buildsOf(lane.brief) - 1
            ? toBuild(lane.brief, lane.task + 1)
            : { ...lane, task: null };
        const judged = event.judged ?? [];
        if (lane.pr === null)
          return { _tag: "Publish", brief: lane.brief, round: lane.round, opens: lane.opens, sha: lane.sha, judged };
        return toShip({ ...lane, pr: lane.pr, judged }, rules);
      };
      const found = event._tag === "ReviewFailed" ? (event.found ?? []) : [];
      const first = legacyFoundIds ? nextOf(lane.brief.criteria) : lane.brief.nextCriterionId;
      const reviewed = found.length ? { ...lane, brief: withFoundIn(lane.brief, found, lane.task, first) } : lane;
      const then = after(reviewed);
      if (!event.disputes) return then;
      const { findings, breaks = [] } = event._tag === "ReviewFailed" ? event : { findings: [] };
      return { _tag: "AwaitDecision", disputes: event.disputes, then, review: reviewed, findings, ...blockingIds(event), breaks };
    }
    case "AwaitDecision":
      if (event._tag === "DecisionKept") return lane.then;
      if (event._tag === "DecisionChanged") {
        const findings = [...lane.findings, `The owner changed a decision the review questioned: ${event.note}`];
        // The owner's new decision is a line for the fixer, not a finding: it has no id.
        const ids = lane.ids && { ids: [...lane.ids, null] };
        return fix(lane.review, { from: "review", findings, ...ids }, rules, reviewStop(lane.review.sha, findings, lane.breaks));
      }
      return refuse();
    case "Fix":
      return event._tag === "Fixed"
        ? afterWork(checkAgain(lane, noted(lane.brief, event)), event.touched, lane.problem)
        : refuse();
    case "AwaitTouchedOk":
      if (event._tag === "TouchedOk") return lane.then;
      if (event._tag === "TouchedRedo") return { ...lane, _tag: "PutBack", note: event.note };
      return refuse();
    case "PutBack":
      return event._tag === "FilesPutBack" ? afterPutBack(lane) : refuse();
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
      if (event._tag === "HeadMoved") return checkAgain(lane);
      // The same work under its last name: the review's grades and the owner's yes still hold.
      if (event._tag === "RecordNamed" && event.from === lane.sha) return { ...lane, sha: event.sha };
      if (event._tag === "MainMoved") return stillTaken(lane);
      if (event._tag === "CiFailed")
        return event.sha === lane.sha ? fix(lane, { from: "ci", output: event.output }, rules, redStop("GitHub's CI checks")) : checkAgain(lane);
      if (event._tag === "MergeAsked" && !lane.approved) {
        const { approved: _, ...shipping } = lane;
        return { ...shipping, _tag: "AwaitShipOk", reasons: event.reasons };
      }
      return refuse();
    case "Parked": {
      const from = lane.from;
      // Parked on mutants its writer could not kill: the owner may let them live instead of trying again.
      if (event._tag === "MutantsLive" && from._tag === "AnswerMutants") {
        const { survived: _, tries: __, note: ___, ...loop } = from;
        return { ...loop, _tag: "Review" };
      }
      // Parked because the builder changed nothing: the owner may go on with the work as it is (tea).
      if (event._tag === "WentOn" && lane.goOn === true && from._tag === "Build") return asBuilt(from, rules);
      const held = heldFix(lane);
      if (event._tag === "TakenAsIs" && held !== null && lane.stop?.mergeable) return { ...checkAgain(held), taken: lane.stop.sha };
      // One fix round on the work already there, with no test writer: the cut spends any rounds a stall left.
      if (event._tag === "ScopeCut" && held !== null && cutProblem(lane, event.drop ?? []) === null)
        return { ...held, brief: withoutLines(held.brief, event.drop ?? [], held.task), round: Math.max(held.round, rules.rounds), cut: true };
      if (event._tag !== "Resumed") return refuse();
      // The files the owner sent back are not back yet, or a task's tests are not on the lane: a recheck may not skip that,
      // or the checks run on the changed tests, or without them.
      if (event.recheck !== true || from._tag === "PutBack" || from._tag === "GiveTests") return from;
      // Parked from Build: the person finished the work by hand, so no builder runs again.
      if (from._tag === "Build") return asBuilt(from, rules);
      // Parked from TestFindings has no top-level round; the fix round under it does (tea-style recheck).
      if (from._tag === "TestFindings") return checkAgain(from.fixing);
      return "round" in from ? stillTaken({ pr: null, task: null, ...from }) : refuse();
    }
    case "Closed":
      return event._tag === "Restarted" && lane.keepIssue ? start : refuse();
    case "Done":
      return refuse();
  }
};

export const fold = (events: Iterable<Event>, rules: Rules): Lane => {
  let lane: Lane = start;
  for (const event of events) lane = replay(lane, event, rules);
  return lane;
};

/** Who moves the lane next. */
export type Mover = "agent" | "code" | "person" | "nobody";

export const moverOf = (lane: Lane): Mover => {
  switch (lane._tag) {
    case "Build":
    case "Fix":
      return "agent";
    case "Triage":
    case "Plan":
    case "Check":
    case "Review":
    case "Exam":
    case "ExamReview":
    case "ExamMerge":
    case "Tests":
    case "TestFindings":
    case "GiveTests":
    case "Mutate":
    case "AnswerMutants":
    case "PutBack":
    case "Publish":
    case "Ship":
      return "code";
    case "AwaitAnswer":
    case "AwaitPlanOk":
    case "AwaitShipOk":
    case "AwaitDecision":
    case "AwaitExamOk":
    case "AwaitTestsOk":
    case "AwaitMutantsOk":
    case "AwaitTouchedOk":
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
  Build: ["Stuck"],
  Fix: ["Stuck"],
} as const satisfies Partial<Record<Step, ReadonlyArray<EventTag>>>;

/** The events a person may give at each person step. */
export const personEvents = {
  AwaitAnswer: ["Answered"],
  AwaitPlanOk: ["PlanApproved", "PlanChangesAsked"],
  AwaitShipOk: ["ShipApproved"],
  AwaitDecision: ["DecisionKept", "DecisionChanged"],
  AwaitExamOk: ["ExamApproved", "ExamRedo", "ExamCut", "PlanChangesAsked"],
  AwaitTestsOk: ["TestsOk", "TestsRedo"],
  AwaitMutantsOk: ["MutantsLive", "MutantsRedo"],
  AwaitTouchedOk: ["TouchedOk", "TouchedRedo"],
  Parked: ["Resumed", "MutantsLive", "WentOn", "TakenAsIs", "ScopeCut"],
} as const satisfies Partial<Record<Step, ReadonlyArray<EventTag>>>;

const OWNERS: ReadonlySet<EventTag> = new Set<EventTag>([...Object.values(personEvents).flat(), "ClosedByOwner", "Restarted", "Started"]);

/** Whether the owner gave this event, so the time before it was spent waiting on them. A review's own ExamRedo is not theirs. Pure. */
export const isOwners = (event: Event): boolean => (event._tag === "ExamRedo" ? event.owner === true : OWNERS.has(event._tag));
