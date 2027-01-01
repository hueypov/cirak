/**
 * What the commands do with a lane: move it by one event and tell GitHub, run the code steps, and say what is next.
 * `next` runs every code step (checks, merge) itself and stops only where an agent or a person must act.
 */
import { dirname } from "node:path/posix";
import { Cause, Effect, Fiber } from "effect";
import { CODE_TTL, claimOf, holds, isOwn, lostWhy, WAIT_TTL } from "./lock.ts";
import { type Guard, guarded, once } from "./writes.ts";
import { mustRead, namesOf, type NotOurs, type Reader, sameLogin, stillOurs, unlessTaken } from "./takeover.ts";
import { type AgentLane, briefOf, followUpOf } from "./briefs.ts";
import { checkAt, type CheckResult, type NotCompared, type Retried, retriedOf, testsAt, testsIn, waitFor, withCopy } from "./check.ts";
import { writtenFiles } from "./tests.ts";
import { mutantsForm, mutantsPrompt, mutateIn, readAnswered, spansOf } from "./mutation.ts";
import { mutantText, placeIn } from "./mutant.ts";
import { diagnosticOf, type Drafted, fileProblems, findingProperties, includedBy, loadBroke, readRun, readWritten, resultsOf, saidOf, surpriseWords, writerForm, writerPrompt } from "./testwriter.ts";
import { CLOSED_BY_OWNER, comparable, dropListOf, fileListOf, type OtherLane, OVERLAP_LIMIT, overlapText, PLAN_READY, plannedFilesIn, RULES_DROPPED, uncheckedText } from "./overlap.ts";
import { overviewOf } from "./overview.ts";
import { addedLines } from "./exam.ts";
import { checkHead, localAt, passedAt, redOnMain, reportRun } from "./local-checks.ts";
import { ciOf, githubVerdict, joinedVerdict, noneRequired, redNames, redText } from "./ci.ts";
import { approvalOf, CODEOWNERS_FILES, ownerRulesOf } from "./codeowners.ts";
import { examCriteria, examForm, examPrompt, type ExamChange, examReasons, isRuleOf, readExam } from "./exam.ts";
import { criteriaOf, listOf } from "./criteria.ts";
import { type Landing, readyRules, readyToMerge, wrongBranch } from "./ready.ts";
import { isDraft, numberedAs } from "./record.ts";
import { Lean, type LeanAsk, type LeanError, READ_TOOLS } from "./lean.ts";
import { childSpends } from "./logs.ts";
import {
  addsWork,
  aheadOfBase,
  catchUp,
  changedFiles,
  changedBetween,
  changedSince,
  commitFiles,
  committed,
  diffOf,
  dropLane,
  filesAt,
  textAt,
  contains,
  contentOf,
  hasFetchedMain,
  headOf,
  inProject,
  keepClosed,
  lastHeld,
  mergeRefOf,
  onOrigin,
  type LaneHome,
  laneRef,
  type Base,
  baseAfter,
  baseFor,
  baseName,
  fetchBase,
  MAIN,
  type Place,
  fetchRules,
  fetchWork,
  nameRecord,
  onBase,
  prHasMain,
  putBack,
  baseTip,
  replays,
  testedOn,
  keepBrokenDraft,
  keepHere,
  publishLane,
  movedPast,
  parentsOf,
  pushedMeanwhile,
  pushTo,
  saveLane,
  savedOf,
  stepFolders,
  sweep,
  tipOf,
  uncommitted,
  workspace,
} from "./local.ts";
import { deviationsText, prBodyOf, type Report } from "./report.ts";
import { eventOfPlan, eventOfTriage, MAX_OTHERS, packIntake, planForm, planPrompt, triageForm, triagePrompt } from "./intake.ts";
import { findingsOf, idsRaisedAs } from "./findings.ts";
import { briefOf as reviewBriefOf, decisionsOf, gateReview, OWN_COMMENT, packReview, readSheet, reviewForm, reviewPrompt, ruleOf, type Ticket, verdictOf } from "./review.ts";
import { foundOf, type Found, mergedOf, modeOf, noiseOf, NONE, type RatingWord, talliesOf } from "./ratings.ts";
import { KINDS, rubricFor } from "./rubric.ts";
import { accountOf, type AgentStep, type Config, ConfigError, type FixIn, rulesOf, type Target as T3Target, targetOf, userFile } from "./config.ts";
import { Forge, ForgeError, type OpenIssue, type OpenPr, type PrInfo, type Repo } from "./forge.ts";
import { agentEvents, type Brief, buildsOf, type Covered, cutProblem, type Event, examCutProblem, heldPaths, judgedIds, type Lane, type LaneTask, type Left, moverOf, personEvents, smallProblems, type Step, unbuiltOf } from "./lane.ts";
import { addedTo, highestOf, type Kept, Store, StoreError } from "./store.ts";

export type Target = {
  readonly repo: Repo;
  readonly issue: number;
  /** The project's own folder, where the chat runs. */
  readonly root: string;
  /**
   * The settings on the default branch when the run started. The steps that check or merge work, and the review of the
   * rule changes, read them again with `settingsAt`; every other step uses these.
   */
  readonly config: Config;
  /**
   * The settings committed at a commit, loaded as `config` was; throws when they do not load. Without it, every
   * step keeps `config`. `branch`: the branch the commit is from, for the message when they do not load; missing: the
   * default branch.
   */
  readonly settingsAt?: (sha: string, branch?: string) => Config;
};

/**
 * A target with its lane's own branch and the one it builds on, which only the lane's events tell (`branchOf`, `baseOf`):
 * what every read or write of that branch takes, and every comparison with the base.
 */
type OnBranch = Target & { readonly branch: string; readonly base: Base };

const LABEL_PREFIX = "cirak:";
const labelOf = (lane: Lane): string => {
  switch (lane._tag) {
    case "AwaitAnswer":
    case "AwaitPlanOk":
    case "AwaitShipOk":
    case "AwaitDecision":
    case "AwaitExamOk":
    case "AwaitTestsOk":
    case "AwaitMutantsOk":
    case "AwaitTouchedOk":
    case "Parked":
      return `${LABEL_PREFIX}needs-you`;
    default:
      return `${LABEL_PREFIX}${lane._tag.toLowerCase()}`;
  }
};

const short = (sha: string) => sha.slice(0, 7);

const retriedWords = (names: ReadonlyArray<string>) => `Needed a second run: ${names.join(", ")}`;

/** Where no comment says how the checks ended, a warning names the ones that needed a second run. */
const warnRetried = ({ retried }: Retried) => (retried ? Effect.logWarning(retriedWords(retried)) : Effect.void);

/** One warning for each comparison with the base that gave no answer: the red checks it was for, and why. */
const warnNotCompared = (missed: ReadonlyArray<NotCompared>, base: Base) =>
  Effect.forEach(missed, ({ names, why }) => Effect.logWarning(`Could not compare ${names.join(", ")} with ${baseName(base)}: ${why}`), { discard: true });

/** The same for the one red check of a run before review. */
const warnRedNotCompared = ({ name, notCompared }: Extract<CheckResult, { _tag: "Red" }>, base: Base) =>
  warnNotCompared(notCompared === undefined ? [] : [{ names: [name], why: notCompared }], base);

const numbered = (lines: ReadonlyArray<string>, from = 0) => lines.map((line, i) => `${from + i + 1}. ${line}`).join("\n");
/**
 * As `numbered`, with an item's later lines indented to its text, so a code fence it leaves open ends with the item and
 * hides nothing after it.
 */
const numberedNested = (lines: ReadonlyArray<string>) =>
  lines
    .map((line, i) => {
      const marker = `${i + 1}. `;
      return `${marker}${line.replace(/\n/g, `\n${" ".repeat(marker.length)}`)}`;
    })
    .join("\n");
/** A review's advice, numbered on from its findings: `rate` takes these numbers. */
const adviceBlock = (advice: ReadonlyArray<string>, from = 0): string => `\n\nAdvice, not blocking:\n${numbered(advice, from)}`;

/** Opening of a review-made ExamRedo note: findings follow as top-level `- ` lines. */
const REVIEW_EXAM_REDO = "a review of the rule changes found:\n";

/** The brief a lane carries, including under fixing / from / the reviewed loop. */
const briefOn = (lane: Lane): { readonly criteria: ReadonlyArray<{ readonly id: string; readonly text: string }> } | null => {
  if ("brief" in lane) return lane.brief;
  if (lane._tag === "TestFindings") return lane.fixing.brief;
  if (lane._tag === "AwaitDecision") return lane.review.brief;
  if (lane._tag === "AwaitTouchedOk" || lane._tag === "PutBack") return lane.then.brief;
  if (lane._tag === "Parked") return briefOn(lane.from);
  return null;
};

/** The PR on this lane (or under fixing / from / then), or null when the work still has none. */
const prOn = (lane: Lane): number | null => {
  if ("pr" in lane && lane.pr !== null && lane.pr !== undefined) return lane.pr;
  if (lane._tag === "Exam" && lane.redo !== null) return lane.redo.pr;
  if (lane._tag === "TestFindings") return lane.fixing.pr;
  if (lane._tag === "AwaitDecision" && "pr" in lane.review) return lane.review.pr ?? null;
  if (lane._tag === "AwaitTouchedOk" || lane._tag === "PutBack") return lane.then.pr;
  if (lane._tag === "Parked") return prOn(lane.from);
  return null;
};

/** The PR that was open from the branch this lane continues, before its own work is on it; null when there is none. */
const continuedPr = (lane: Lane): number | null => ("brief" in lane ? (lane.brief.continues?.pr ?? null) : null);

/**
 * Criterion words inside a grade bullet: nest continuation lines so a criterion's own `1.` / `2.`
 * Markdown cannot form a second top-level numbered list beside findings and advice.
 */
const gradeCriterion = (text: string): string => `: ${text.replace(/\n/g, "\n  ")}`;

/**
 * Criterion grades on a review that has a PR. No-PR work keeps today's issue text without a Grades
 * section. Failed rows always print; passed judged lines need the brief (mutants pin the empty case).
 */
const gradesOf = (event: Event, lane: Lane): string => {
  if (prOn(lane) === null) return "";
  if (event._tag === "ReviewFailed" && event.rows?.length) {
    const criteria = briefOn(lane)?.criteria ?? [];
    return `\n\nGrades:\n${event.rows
      .map((r) => {
        const text = criteria.find((c) => c.id === r.id)?.text;
        return `- ${r.id} v${r.version} ${r.grade}${text ? gradeCriterion(text) : ""}`;
      })
      .join("\n")}`;
  }
  if (event._tag === "ReviewPassed" && !event.carried && event.judged?.length) {
    const criteria = briefOn(lane)?.criteria ?? [];
    if (criteria.length === 0) return "";
    return `\n\nGrades:\n${event.judged
      .map((j) => {
        const text = criteria.find((c) => c.id === j.id)?.text;
        return `- ${j.id} v${j.version}${text ? gradeCriterion(text) : ""}`;
      })
      .join("\n")}`;
  }
  return "";
};

/** What a review's comment ends with: what it did not look at, and what was unclear. A decision it questions is asked in the owner's chat. */
const reviewTail = (event: { readonly skipped?: ReadonlyArray<string>; readonly gaps?: ReadonlyArray<string> }) =>
  `${event.skipped?.length ? `\n\nNot looked at:\n${event.skipped.map((s) => `- ${s}`).join("\n")}` : ""}${event.gaps?.length ? `\n\nLeft unclear to the reviewer:\n${event.gaps.map((g) => `- ${g}`).join("\n")}` : ""}`;

/** "Where it left the plan", for a build's or fix's comment: its deviations, then its notes. Empty when there are none. */
const leftPlan = (event: { readonly deviations?: ReadonlyArray<string>; readonly notes?: ReadonlyArray<string> }) => {
  const lines = [...(event.deviations ?? []), ...(event.notes ?? [])];
  return lines.length ? `\n\nWhere it left the plan:\n${deviationsText(lines)}` : "";
};

/** A report's deviations and notes as an event's fields, each left out when empty. */
const said = (report: Report) => ({
  ...(report.deviations.length ? { deviations: report.deviations } : {}),
  ...(report.notes.length ? { notes: report.notes } : {}),
});

/** What the owner judges when a round changed the test writer's files: which files, in a list. */
const touchedList = (files: ReadonlyArray<string>) => `It changed tests the test writer wrote:\n${files.map((f) => `- ${f}`).join("\n")}`;

type Parked = Extract<Lane, { _tag: "Parked" }>;

/** The owner's choices at a stop, each with its command. Merge as it is only where the checks passed. */
const choicesOf = (stop: NonNullable<Parked["stop"]>, base: Base) => [
  ...(stop.mergeable
    ? [{ name: "merge as it is", what: `${baseName(base, "main")} is taken in and the checks run again; if they pass, it merges with no further review`, say: "approve (merge as it is)" }]
    : []),
  { name: "cut the scope", what: "say what to leave out; the rest gets one fix round", say: "cut --note <what to leave out> [--drop <done-when ids, such as c2,c3>]" },
  { name: "close", what: "end the lane", say: "close --why <why>" },
];

const breaksWord = (left: Left) => (left.breaks === null ? "not said" : left.breaks ? "yes" : "no");

/** What the owner chooses on at a stop, in a few lines. */
const stopWords = (lane: Parked, stop: NonNullable<Parked["stop"]>, base: Base): string => {
  const left = `What is left:\n${numbered(stop.left.map((l) => `${l.text} (breaks a normal run: ${breaksWord(l)})`))}`;
  const unbuilt = unbuiltOf(lane);
  const tasks = unbuilt.length ? `\n\nNot built yet: ${unbuilt.map((t) => `task ${t.n} ("${t.title}")`).join(", ")}.` : "";
  return `${left}${tasks}\n\nChoose one:\n${choicesOf(stop, base).map((c) => `- **${c.name}**: ${c.what}`).join("\n")}`;
};

/**
 * The one comment each event leaves on GitHub, so its history stays there. It is a record for every reader. Empty when
 * the event only stops the lane or asks its owner something: that is asked in the owner's chat, by `next`. `base`: what
 * the lane builds on.
 */
export const commentOf = (event: Event, lane: Lane, base: Base = MAIN): string => {
  const line = (() => {
    switch (event._tag) {
      case "Triaged":
        return `Triaged. Done when:\n${listOf(criteriaOf(event.doneWhen))}`;
      case "NotActionable":
        return `Not building this: ${event.reason}`;
      case "Asked":
        return "";
      case "Answered":
        return `The owner answered:\n\n> ${event.answer.replace(/\n/g, "\n> ")}\n\nTriaging again.`;
      case "Planned":
        return `${PLAN_READY}\n\n${event.plan}${event.files ? `\n\n${fileListOf(event.files)}` : ""}`;
      case "PlanApproved":
        return `Plan approved${event.size ? `, as ${event.size}` : ""}. ${lane._tag === "Tests" ? "Writing a test for each property first." : "Building."}`;
      case "ExamLanded":
        return `Rule changes written and opened as #${event.pr}:\n${event.files.map((f) => `- ${f}`).join("\n")}\n\nThey merge first, before any test or code. Checks and a review come next, then the owner's approval.`;
      case "ExamReviewed":
        return `The checks and a review passed on the rule changes at ${short(event.sha)}.${event.advice?.length ? `\n\nAdvice, not blocking:\n${numberedNested(event.advice)}` : ""}\n\nThe rule changes are in #${lane._tag === "AwaitExamOk" ? lane.pr : "?"}.`;
      case "ExamApproved":
        return "Rule changes approved. Checking and merging them.";
      case "ExamRedo":
        return `Rule changes sent back to their writer: ${event.note}${event.advice?.length ? `\n\nAdvice, not blocking:\n${numbered(event.advice, event.findings?.length ?? 0)}` : ""}`;
      case "ExamCut":
        return `${RULES_DROPPED} ${event.note}\n${event.drop.map((path) => `- ${path}`).join("\n")}\n\n${
          lane._tag === "Exam" ? "The writer writes the others again." : `No rule change is left. ${lane._tag === "Tests" ? "Writing a test for each property first." : "Building."}`
        }\n\n${dropListOf(event.drop)}`;
      case "ExamCaughtUp":
        return `Took ${baseName(base, "main")} into the rule changes at ${short(event.sha)}; the rule files are unchanged.`;
      case "ExamMerged":
        return `Rule changes merged as ${short(event.sha)}. ${lane._tag === "Tests" ? "Writing a test for each property first." : "Building."}`;
      case "TestsWritten":
        if (event.found) return "";
        if (lane._tag === "Fix")
          return `Tests for the review's findings, at ${short(event.sha)} on the lane:\n${event.files.map((f) => `- ${f}`).join("\n") || "- (none)"}\n\nRun there:\n${event.checked.map((c) => `- ${c.property}: ${c.result}`).join("\n") || "- (no test)"}\n\nEach fails, as its finding says. Fixing.`;
        return `Tests written first, at ${short(event.held?.from ?? event.sha)} on ${baseName(base)}:\n${event.files.map((f) => `- ${f}`).join("\n") || "- (none)"}${
          event.held ? `\n\nHeld back until their task starts:\n${event.held.tasks.map((h) => `- task ${h.task}: ${h.files.join(", ")}`).join("\n")}` : ""
        }\n\nRun there:\n${event.checked.map((c) => `- ${c.property}: ${c.result}`).join("\n") || "- (no test)"}\n\nEach did as its property says. Building.`;
      case "TestsGiven":
        return `The tests of task ${lane._tag === "Build" ? lane.task + 1 : "?"} are on the lane now, at ${short(event.sha)}:\n${event.files.map((f) => `- ${f}`).join("\n") || "- (none)"}${
          event.kept
            ? `\n\nAnother file was already at these paths, so it stays, and the builder adds the test writer's test in a new file beside it:\n${event.kept.map((f) => `- ${f} (kept as it was)`).join("\n")}`
            : ""
        }\n\nBuilding it.`;
      case "TestsOk":
        return `The owner takes the tests as they are. ${lane._tag === "Fix" ? "Fixing." : "Building."}`;
      case "TestsRedo":
        return `Tests sent back to the writer: ${event.note}`;
      case "TestsBroke":
        return lane._tag === "Parked" ? "" : `The writer's tests did not run (crashed or failed to load); back to the writer:\n\n${event.output}`;
      case "Mutated":
        return `Mutation at ${short(event.sha)}: ${event.found} mutants on the added lines, ${event.ran} run, ${event.killed} killed, ${event.compileErrors} rejected by the typecheck.${event.known ? ` ${event.known} lived that were already answered.` : ""}${
          event.survived.length ? `\n\n${event.survived.length} lived, so a bug like them would pass too. The test writer answers each:\n${event.survived.map((m) => `- ${mutantText(m)}`).join("\n")}` : ""
        }`;
      case "MutantsAnswered":
        // The mutants no test can catch are the owner's question, asked in their chat; the results stay here as a record.
        if (event.cannot.length && !event.killed.length && !event.noise.length) return "";
        return `The test writer answered ${event.cannot.length ? "some of the mutants" : "the mutants"}.${event.killed.length ? `\n\nKilled by new tests (${event.files.join(", ")}), each seen red with its mutant in and green without:\n${event.killed.map((m) => `- ${m}`).join("\n")}` : ""}${
          event.noise.length ? `\n\nNoise, left to live (a test would only lock a detail):\n${event.noise.map((m) => `- ${m.mutant}: ${m.why}`).join("\n")}` : ""
        }`;
      case "MutantsMissed":
        return lane._tag === "Parked" ? "" : `The writer's tests did not kill these (or failed on the code as it is); back to the writer:\n${event.mutants.map((m) => `- ${m}`).join("\n")}`;
      case "MutantsLive":
        return "The owner lets those mutants live.";
      case "MutantsRedo":
        return `The owner wants tests for those mutants: ${event.note}`;
      case "PlanChangesAsked":
        return `Plan changes asked: ${event.note}`;
      case "TaskBuilt": {
        const at = lane._tag === "AwaitTouchedOk" ? lane.then : lane;
        return `Task ${"task" in at && at.task !== null ? at.task + 1 : "?"} built and saved on the lane.${event.touched ? "" : " Checking and reviewing it before the next task."}${leftPlan(event)}`;
      }
      case "Built":
        return `${event.pr ? `Built: #${event.pr}.` : event.touched ? "Built and saved on the lane." : `Built. Checking and reviewing it on this machine; ${continuedPr(lane) === null ? "the PR opens" : `it goes on #${continuedPr(lane)}`} once both pass.`}${leftPlan(event)}`;
      case "Published":
        return `${"asIs" in lane && lane.asIs ? "Checks passed on the work the owner took as it is" : "Checks and review passed"}: ${continuedPr(lane) === event.pr ? "pushed to" : "opened"} #${event.pr}.`;
      case "CaughtUp":
        return `Merged ${baseName(base)} into the work (no conflicts) at ${short(event.sha)}. Checking again.`;
      case "MainConflicts":
        return `${baseName(base, "The default branch")} moved and conflicts with the work in:\n${event.files.map((f) => `- ${f}`).join("\n")}`;
      case "MainMoved":
        return `${baseName(base, "The default branch")} moved. Catching up and checking again.`;
      case "BaseMoved":
        return `\`${event.from}\`, which this lane was built on, is merged into the default branch with #${event.pr}. The lane builds on the default branch from now on, and its PR goes there.${lane._tag === "Check" ? " Taking it in and checking again." : ""}`;
      case "ChecksPassed":
        return `Checks passed at ${short(event.sha)}.${event.retried ? ` ${retriedWords(event.retried)}.` : ""}`;
      case "CiFailed":
        return `GitHub's CI failed at ${short(event.sha)}.\n\n<details><summary>output</summary>\n\n\`\`\`\n${event.output}\n\`\`\`\n</details>`;
      case "ChecksFailed":
        return `Checks failed at ${short(event.sha)}.${event.retried ? ` ${retriedWords(event.retried)}.` : ""}\n\n<details><summary>output</summary>\n\n\`\`\`\n${event.output}\n\`\`\`\n</details>`;
      case "ReviewPassed":
        if (event.carried) return `Review carried from ${short(event.carried)} to ${short(event.sha)}: only ${baseName(base, "main")} moved under it, and the reviewed diff replays to exactly this head.`;
        return `Review passed at ${short(event.sha)}.${gradesOf(event, lane)}${event.advice?.length ? adviceBlock(event.advice) : ""}${reviewTail(event)}`;
      case "ReviewFailed":
        return `Review failed at ${short(event.sha)}:\n${numbered(event.findings)}${gradesOf(event, lane)}${event.advice?.length ? adviceBlock(event.advice, event.findings.length) : ""}${event.found?.length ? `\n\nNew done-when lines from findings no line covered:\n${event.found.map((f) => `- ${f}`).join("\n")}` : ""}${reviewTail(event)}`;
      case "DecisionKept":
        return "The owner keeps their decision. Going on with the review's outcome.";
      case "DecisionChanged":
        return `The owner changed a decision the review questioned: ${event.note}`;
      case "Fixed":
        return `Fix saved.${event.touched ? "" : " Checking again."}${event.summary ? `\n\n${event.summary}` : ""}${leftPlan(event)}`;
      case "TouchedOk":
        return "The owner takes the changed tests. Checking the work next.";
      case "TouchedRedo":
        return `The owner sent the changed tests back: ${event.note}\n\nPutting them back as they were, then one fix round.`;
      case "FilesPutBack":
        return `Tests put back at ${short(event.sha)}, on top of the kept work. Fixing.`;
      case "HeadMoved":
        return `The work moved to ${short(event.sha)}. Checking again.`;
      case "RecordNamed":
        return `The new decision record now has its PR's number, at ${short(event.sha)}. Nothing else changed, so no new review is needed.`;
      case "MergeAsked":
        return "";
      case "ShipApproved":
        return "Merge approved.";
      case "Merged":
        return base.branch === null
          ? `Merged as ${short(event.sha)}.`
          : `Merged into ${baseName(base)} as ${short(event.sha)}. The work is on that branch, not on the default branch, so this issue stays open.`;
      case "Stuck":
      case "BuiltNothing":
        return "";
      case "WentOn":
        return "The owner says go on with the work as it is. Checking it next.";
      case "Resumed":
        return "Resumed.";
      case "TakenAsIs":
        return `The owner takes the work as it is. Taking in ${baseName(base, "main")} and running the checks again; if they pass, it merges with no further review.`;
      case "ScopeCut":
        return `The owner cut the scope: ${event.note}${event.drop?.length ? `\n\nDone-when lines dropped: ${event.drop.join(", ")}.` : ""}\n\nOne fix round for the rest.`;
      case "ClosedByOwner":
        return `${CLOSED_BY_OWNER} ${event.why}\n\nThis lane does no more work. Its branch and any PR it opened are left as they are.${
          event.keepIssue ? " The issue stays open, so a new lane can start on it." : " The issue is closed as not planned. The lane stays closed for good on the machine it ran on, also if the issue is reopened."
        }`;
      case "Restarted":
        return "The owner started a new lane on this issue. It begins at triage, with none of the closed one's steps.";
      case "Started":
        if (event.base)
          return `This lane builds on \`${event.base.branch}\`, from ${short(event.base.sha)}, and works on its own branch \`${event.branch}\`. Its checks and review compare the work with \`${event.base.branch}\`, not with the default branch. The branches and PRs of any earlier lanes are left as they are.`;
        return event.from
          ? `This lane continues from \`${event.branch}\` at ${short(event.from.sha)}${event.from.pr === null ? "" : `, with its PR #${event.from.pr}`}.`
          : `This lane starts fresh, on its own branch \`${event.branch}\`. The branches and PRs of earlier lanes are left as they are.`;
    }
  })();
  if (line === "") return "";
  const round = "round" in lane && lane.round > 0 ? ` (fix round ${lane.round})` : "";
  // Reviews on a PR: round on its own last line so numbered findings/advice stay whole. No-PR reviews and
  // every other event keep the old suffix on the body's last line (c3 / c14).
  const reviewBody =
    (event._tag === "ReviewPassed" && !event.carried) || event._tag === "ReviewFailed" || event._tag === "ExamReviewed";
  const end = round === "" ? "" : reviewBody && prOn(lane) !== null && line.includes("\n") ? `\n${round}` : round;
  return `${OWN_COMMENT}${line}${end}`;
};

/**
 * Whether this ExamRedo is a review's findings posted on the exam PR.
 * Only structured `findings` are reviewer provenance; note wording never decides.
 */
const reviewExamRedo = (event: Extract<Event, { _tag: "ExamRedo" }>): boolean =>
  event.owner !== true && event.findings !== undefined;

/**
 * The PR a review event's full comment belongs on, or null to keep it on the issue.
 * Uses the lane the review ran on. A carried ReviewPassed stays on the issue; only a
 * review-made ExamRedo with structured findings goes to the exam PR.
 */
export const reviewPrOf = (event: Event, lane: Lane): number | null => {
  const pr = prOn(lane);
  if (pr === null) return null;
  switch (event._tag) {
    case "ReviewPassed":
      return event.carried ? null : pr;
    case "ReviewFailed":
    case "ExamReviewed":
      return pr;
    case "ExamRedo":
      return reviewExamRedo(event) ? pr : null;
    default:
      return null;
  }
};

/**
 * What the issue gets in place of a review comment posted on `pr` at `url`: one line with the only link. Under it comes
 * only a passed review's advice, which no fix round brings back. The list is the full comment's, so `rate` takes the
 * same numbers.
 */
export const issueLineOf = (event: Event, lane: Lane, pr: number, url: string): string => {
  const on = `on [#${pr}](${url})`;
  const line = (() => {
    switch (event._tag) {
      case "ReviewPassed":
        return `Review passed at ${short(event.sha)}${event.advice?.length ? `: ${event.advice.length} advice` : ""}, ${on}.`;
      case "ReviewFailed":
        return `Review failed at ${short(event.sha)}: ${event.findings.length} findings, ${on}.`;
      case "ExamReviewed":
        return `The checks and a review passed on the rule changes at ${short(event.sha)}${event.advice?.length ? `: ${event.advice.length} advice` : ""}, ${on}.`;
      case "ExamRedo":
        // Count only from stored findings; never invent a number from note Markdown.
        return `Rule changes sent back to their writer: ${event.findings!.length} findings${event.advice?.length ? `, ${event.advice.length} advice` : ""}, ${on}.`;
      default:
        return `${event._tag}, ${on}.`;
    }
  })();
  const advice = event._tag === "ReviewPassed" && event.advice?.length ? adviceBlock(event.advice) : "";
  const round = "round" in lane && lane.round > 0 ? ` (fix round ${lane.round})` : "";
  const body = `${line}${advice}`;
  // On its own last line under a longer body, so it never sticks to the last piece of advice.
  const end = round !== "" && body.includes("\n") ? `\n${round}` : round;
  return `${OWN_COMMENT}${body}${end}`;
};

/**
 * Removes the step folders of a lane that is Done or Closed; any other lane keeps its own. Every ending goes through
 * here, because `move` calls it where the end is kept: `cirak close` ends a lane too, and nobody runs `next` after it.
 * `next` calls it again, so running it on an ended lane retries what was left. A closed lane keeps its saved commits:
 * before its PR is open they are only on this machine. Failing never undoes the end; it names each folder left.
 */
const cleanUp = (t: Target, lane: Lane) =>
  Effect.gen(function* () {
    if (lane._tag !== "Done" && lane._tag !== "Closed") return;
    yield* tryOr(() => (lane._tag === "Done" ? sweep(t.root, t.repo, t.issue, lane.pr) : sweep(t.root, t.repo, t.issue, null, "keep")));
    const left = yield* tryOr(() => stepFolders(t.repo, t.issue));
    if (left.length > 0) yield* Effect.logWarning(`the lane has ended, but could not remove: ${left.join(", ")}`);
  }).pipe(Effect.catch((why) => Effect.logWarning(`the lane has ended, but could not clean up its step folders: ${why}`)));

/**
 * Labels the issue with the newest lane on the ledger. It reads again after each write, because a later move may finish
 * while the write is slow, and writes until the two agree. Each extra write needs a new event, so it ends. Failing
 * never undoes the event.
 */
const labelNewest = (t: Target, event: Event) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const forge = yield* Forge;
    const newest = store.read(t.repo, t.issue, rulesOf(t.config)).pipe(Effect.map((kept) => labelOf(kept.lane)));
    let written: string | null = null;
    for (let label = yield* newest; label !== written; label = yield* newest) {
      yield* forge.setLabel(t.repo, t.issue, label, LABEL_PREFIX);
      written = label;
    }
  }).pipe(Effect.catch((e) => Effect.logWarning(`kept ${event._tag}, but could not label the issue: ${e.why}`)));

/** Keeps one event, and removes the step folders if it ended the lane. Writes nothing to GitHub. */
const keep = (t: Target, kept: Kept, event: Event) =>
  Effect.gen(function* () {
    const next = yield* (yield* Store).append(t.repo, t.issue, kept, event, rulesOf(t.config));
    yield* cleanUp(t, next.lane);
    return next;
  });

/**
 * Keeps one event (`keep`), then leaves its comment and the label. GitHub failing to take those never undoes the event.
 * Once someone else has the issue the event is still kept, so finished work is not lost, but GitHub gets neither. An
 * event that only stops the lane or asks its owner something writes no comment, but still sets the label.
 * If the PR comment fails, the full review text falls back onto the issue. One move awaits its own PR then
 * issue posts in order; concurrent moves share no queue, so cross-move issue order is best-effort. The label is not
 * this move's own: it follows the newest lane on the ledger, also when GitHub took no comment. `note`: what the comment
 * says after the event's own words.
 */
export const move = (t: Target, kept: Kept, event: Event, note: string | null = null) =>
  Effect.gen(function* () {
    const next = yield* keep(t, kept, event);
    yield* unlessTaken(t, () => tell(onBranch(t, next.events), kept.lane, next.lane, event, note));
    return next;
  });

/** Leaves the comment and the label of `event`, which moved the lane from `before` to `after`. */
const tell = (t: OnBranch, before: Lane, after: Lane, event: Event, note: string | null) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const onIssue = (text: string) => forge.comment(t.repo, t.issue, text);
    const words = commentOf(event, after, t.base);
    const full = note === null ? words : `${words}\n\n${note}`;
    // Route from the lane the review ran on, before the transition hides its PR under fixing / from / then.
    const pr = reviewPrOf(event, before);
    yield* Effect.gen(function* () {
      if (words === "") return;
      if (pr === null) {
        yield* onIssue(full);
      } else {
        const onPr = yield* forge.comment(t.repo, pr, full).pipe(Effect.result);
        if (onPr._tag === "Failure") {
          yield* Effect.logWarning(`kept ${event._tag}, but GitHub did not take the note: ${onPr.failure.why}`);
          yield* onIssue(full);
        } else {
          yield* onIssue(issueLineOf(event, after, pr, onPr.success.url));
        }
      }
    }).pipe(Effect.catch((e) => Effect.logWarning(`kept ${event._tag}, but GitHub did not take the note: ${e.why}`)));
    yield* labelNewest(t, event);
  });

/**
 * Keeps what one lean run spent. Failing to keep it never stops the lane. `resumed`: the run went on in a session, whose
 * `highest` total so far (null: unknown) comes off the total it reports. With either unknown, so is the run's price.
 */
const keepSpend = (
  t: Target,
  step: Step,
  model: string,
  session: string | null,
  done: Pick<LeanError, "usd" | "usage">,
  resumed: { readonly highest: number | null } | null = null,
) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const u = done.usage ?? { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
    const price =
      resumed === null
        ? { usd: done.usd }
        : { usd: resumed.highest === null || done.usd === null ? null : addedTo(resumed.highest, done.usd), own: true as const };
    yield* store
      .spend(t.repo, t.issue, { step, model, session, ...price, ...u })
      .pipe(Effect.catch((e) => Effect.logWarning(`could not keep the spend: ${e.why}`)));
  });

type Answer = { readonly event: Event } | { readonly refused: string };
type Read<A> = { readonly value: A } | { readonly refused: string };
type Ran<A> = { readonly value: A } | { readonly stuck: Event };

const stuck = (reason: string): Ran<never> => ({ stuck: { _tag: "Stuck", reason } });

/** Who fills a form that can stop the lane; null for a form without a `stuck` field. */
const writerOf = (form: unknown): string | null =>
  form === examForm ? "the writer of rule changes" : form === writerForm || form === mutantsForm ? "the test writer" : null;

/** A writer's own `stuck` text, and whether files came with it. Null when the form holds no such text. */
const stopOf = (form: unknown): { readonly stop: string; readonly files: boolean } | null => {
  if (typeof form !== "object" || form === null || !("stuck" in form) || typeof form.stuck !== "string" || !form.stuck.trim()) return null;
  return { stop: form.stuck, files: "files" in form && Array.isArray(form.files) && form.files.length > 0 };
};

/** Asks a writer whose answer holds both files and a `stuck` text which of the two it means. */
const whichPrompt = (stop: string): string =>
  `Your form holds files, and also this text in \`stuck\`: ${JSON.stringify(stop)}. Which of the two do you mean: the files, or the stop? Answer the whole form again. To hand over the files, set \`stuck\` to null. To stop, put the reason in \`stuck\` and leave all lists empty.`;

/**
 * One lean run, read by `readOf`: its model, then its backup if the run fails. A refused form is asked again, in the
 * same session, up to `asks` times: cheap, since the session is cached. If asking again fails, the backup starts afresh
 * with the full prompt, since a session belongs to one account. A writer's answer with both files and a `stuck` text is
 * asked about once per session, beside those `asks`; any other `stuck` text stops the lane and names the step. Every
 * run's spend is kept, a resumed one at only what it added. Answers what `readOf` read, or the Stuck event that says why there is nothing.
 */
const leanRead = <A>(
  t: Target,
  step: Step,
  agent: AgentStep,
  ask: Omit<LeanAsk, "model" | "account" | "effort" | "budget" | "resume">,
  readOf: (form: unknown) => Read<A>,
  asks = 1,
) =>
  Effect.gen(function* () {
    const writer = writerOf(ask.form);
    // why: a writer can park a clash even when its empty lists would fail ordinary validation.
    const readAnswer = (form: unknown) => (writer === null ? null : stopOf(form)) ?? readOf(form);
    const lean = yield* Lean;
    const settings = t.config.agents[agent];
    const models = [...new Set([settings.model, settings.backup])];
    const fails: Array<string> = [];
    nextModel: for (const model of models) {
      const base = { ...ask, model, account: accountOf(model, t.config.accounts), effort: settings.effort, budget: settings.budget, resume: null };
      const first = yield* lean.run(base).pipe(Effect.result);
      if (first._tag === "Failure") {
        yield* keepSpend(t, step, model, null, first.failure);
        if (first.failure.kind === "budget") return stuck(`the ${agent} run hit its $${settings.budget} budget. Raise [agents.${agent}] budget, then resume.`);
        fails.push(`${model}: ${first.failure.why}`);
        continue;
      }
      yield* keepSpend(t, step, model, first.success.session, first.success);
      let session = first.success.session;
      let highest = first.success.usd;
      let read = readAnswer(first.success.form);
      let refusals = 0;
      let questioned = false;
      while (!("value" in read)) {
        let prompt: string;
        let problem: string;
        if ("stop" in read) {
          if (questioned || !read.files) return stuck(`${writer} stopped in ${step}: ${read.stop}`);
          questioned = true;
          prompt = whichPrompt(read.stop);
          problem = `form held both files and a \`stuck\` text (${read.stop})`;
        } else {
          refusals++;
          if (refusals > asks) return stuck(`the ${agent} form was refused ${refusals} times: ${read.refused}`);
          prompt = `Your form was refused: ${read.refused} Answer the form again.`;
          problem = `form was refused (${read.refused})`;
        }
        const again = yield* lean.run({ ...base, prompt, resume: session }).pipe(Effect.result);
        if (again._tag === "Failure") {
          yield* keepSpend(t, step, model, session, again.failure, { highest });
          const why = `${problem}, and asking again failed: ${again.failure.why}`;
          if (again.failure.kind === "budget") return stuck(`the ${agent} ${why}`);
          fails.push(`${model}: the ${why}`);
          continue nextModel;
        }
        session = again.success.session;
        yield* keepSpend(t, step, model, session, again.success, { highest });
        highest = highestOf(highest, again.success.usd);
        read = readAnswer(again.success.form);
      }
      return { value: read.value } satisfies Ran<A>;
    }
    return stuck(`the ${agent} run failed on every model. ${fails.join("; ")}`);
  });

/** One lean step whose form is the lane's event. Answers the event, or Stuck with the reason. */
const runLean = (
  t: Target,
  step: Step,
  agent: AgentStep,
  ask: Omit<LeanAsk, "model" | "account" | "effort" | "budget" | "resume">,
  answerOf: (form: unknown) => Answer,
  asks = 1,
) =>
  leanRead(
    t,
    step,
    agent,
    ask,
    (form): Read<Event> => {
      const answer = answerOf(form);
      return "event" in answer ? { value: answer.event } : answer;
    },
    asks,
  ).pipe(Effect.map((ran) => ("value" in ran ? ran.value : ran.stuck)));

/**
 * Runs `f`, a step's short git work, which blocks the process. It yields first, so a lock renewal that is due runs
 * between two of these: a row of them on a slow machine could otherwise outlast the lock.
 */
const tryOr = <A>(f: () => A) =>
  Effect.yieldNow.pipe(Effect.andThen(Effect.try({ try: f, catch: (e) => (e instanceof Error ? e.message : String(e)) })));

/**
 * What a step that pushes, merges or reviews the rule changes leaves when it could not: the lane stops, with why. A
 * taken issue (`NotOurs`) is no such stop: it passes through, so the command is refused and the lane stays at its step.
 */
const orStuck = (reason: (why: string) => string) =>
  Effect.catch((e: string | NotOurs) => (typeof e === "string" ? Effect.succeed({ _tag: "Stuck", reason: reason(e) } satisfies Event) : Effect.fail(e)));

/** Keeps `sha` on this machine when `check` finds the issue is not ours, so work that may not be pushed is not lost. */
const orKeepHere = <R>(t: Target, sha: string, check: Effect.Effect<void, string | NotOurs, R>) =>
  check.pipe(Effect.tapError((e) => (typeof e === "string" ? Effect.void : tryOr(() => keepHere(t.root, t.issue, sha)).pipe(Effect.ignore))));

/**
 * Saves `sha` on the lane. With a PR open that pushes it, so the issue must still be ours; if it is not, the commit is
 * kept on this machine only. `reader`: who reads that refusal.
 */
const saveOurs = (t: Target, home: LaneHome, sha: string, save: typeof saveLane = saveLane, reader: Reader = "owner") =>
  Effect.gen(function* () {
    if (home.published) yield* orKeepHere(t, sha, stillOurs(t, reader));
    yield* tryOr(() => save(t.root, home, sha));
  });

/**
 * The review, run lean: pack, gate, one reviewer (tea runs one; a focus is only an option there), its form as the lane's event.
 * Exported so tests can run it without git.
 */
export const review = (target: Target, lane: Extract<Lane, { _tag: "Review" }>, issue: Ticket, { events, before }: Kept) =>
  Effect.gen(function* () {
    const t = onBranch(target, events);
    const store = yield* Store;
    const noise = noiseOf(t.issue, events, yield* store.ratings(t.repo).pipe(Effect.mapError((e) => e.why)), before);
    // By id: a point raised again after its noise rating has another text when its lines moved.
    const noisy = idsRaisedAs(events, noise);
    const pack = yield* tryOr(() =>
      packReview(t.root, {
        issue: { ...issue, number: t.issue },
        change: `${lane.pr === null ? `the branch ${t.branch} (${continuedPr(lane) === null ? "no PR yet" : `its PR #${continuedPr(lane)} does not have this commit yet`})` : `PR #${lane.pr}`}${
          lane.task === null ? "" : `, task ${lane.task + 1} of ${lane.brief.tasks.length} ("${lane.brief.tasks[lane.task]!.title}"), against that task's done-when lines only`
        }`,
        head: lane.sha,
        criteria: lane.brief.criteria.filter((c) => judgedIds(lane.brief, lane.task).includes(c.id)),
        plan: lane.brief.plan,
        deviations: [...lane.brief.deviations, ...(lane.brief.notes ?? [])],
        small: lane.brief.small === true,
        continued: lane.brief.continues !== undefined,
        decisions: decisionsOf(events),
        checks: t.config.checks.map((c) => c.name),
        noise,
        open: findingsOf(events).filter((f) => !noisy.has(f.id)),
      }, t.base),
    );
    const stop = gateReview(pack);
    if (stop !== null) return { _tag: "Stuck", reason: stop } satisfies Event;
    const brief = reviewBriefOf(pack);
    const cwd = yield* tryOr(() => workspace(t.root, t.repo, t.issue, "Review", { _tag: "Lane", home: homeOf(t, lane.pr) }));
    const ran = yield* leanRead(
      t,
      "Review",
      "review",
      { cwd, tools: READ_TOOLS, prompt: reviewPrompt(pack), form: reviewForm },
      (form) => readSheet(form, brief),
      REVIEW_ASKS,
    );
    if ("stuck" in ran) return ran.stuck;
    return verdictOf(ran.value, lane.sha, brief);
  }).pipe(Effect.catch((why: string) => Effect.succeed({ _tag: "Stuck", reason: `could not review: ${why}` } satisfies Event)));

/** Times a refused review sheet is asked again: its checks are strict too. */
const REVIEW_ASKS = 2;

/** Times a refused plan is asked again: its checks are strict, and each ask is a cached turn. */
const PLAN_ASKS = 2;

/** Triage or plan, run lean at the base's tip, or at the last commit of the work the lane continues. */
const intake = (t: OnBranch, lane: Extract<Lane, { _tag: "Triage" | "Plan" }>, issue: Ticket) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const others = lane._tag === "Triage" ? yield* forge.issues(t.repo, MAX_OTHERS).pipe(Effect.mapError((e) => e.why)) : [];
    const from = lane.continues;
    // The lane has no commits of its own before its plan is built, so this also puts right a start that could not save these.
    if (from) yield* tryOr(() => keepHere(t.root, t.issue, from.sha));
    const pack = yield* tryOr(() => packIntake(t.root, { ...issue, number: t.issue }, others, from, t.base));
    const cwd = yield* tryOr(() => workspace(t.root, t.repo, t.issue, lane._tag, from ? { _tag: "At", sha: from.sha } : { _tag: "Default", base: t.base }));
    return lane._tag === "Triage"
      ? yield* runLean(t, "Triage", "triage", { cwd, tools: READ_TOOLS, prompt: triagePrompt(pack, lane.answers), form: triageForm }, (form) =>
          eventOfTriage(form, pack.others),
        )
      : yield* runLean(
          t,
          "Plan",
          "plan",
          { cwd, tools: READ_TOOLS, prompt: planPrompt(pack, lane.criteria, lane.note, lane.nextCriterionId), form: planForm },
          (form) => eventOfPlan(form, lane.criteria, lane.note !== null, {
            exists: (path) => onBase(t.root, path, t.base),
            base: baseName(t.base),
            isRule: isRuleOf(t.config.exam),
            ...(from && { continues: { branch: from.branch, has: (path: string) => textAt(t.root, from.sha, path) !== null } }),
          }, lane.nextCriterionId),
          PLAN_ASKS,
        );
  }).pipe(Effect.catch((why: string) => Effect.succeed({ _tag: "Stuck", reason: `could not ${lane._tag.toLowerCase()}: ${why}` } satisfies Event)));

/**
 * The last passing review, carried to `sha` when only its base moved under it (tea: stages/pipeline/carry.ts, `replayed`):
 * its diff, replayed onto the base commit `sha` was tested on, gives exactly `sha`'s tree. When code then gave the reviewed
 * work's record its number, the replay starts from that commit. Null when it must be reviewed.
 */
const carryOf = (t: OnBranch, events: ReadonlyArray<Event>, lane: Extract<Lane, { _tag: "Review" }>): Event | null => {
  const sha = lane.sha;
  const last = events.findLast((e) => e._tag === "ReviewPassed");
  if (last?._tag !== "ReviewPassed" || last.base === undefined || last.sha === sha) return null;
  // Only a review of the same lines, at their versions now: a task's review never stands for another's, or the last one.
  const now = lane.brief.criteria.filter((c) => judgedIds(lane.brief, lane.task).includes(c.id)).map((c) => `${c.id} v${c.version}`);
  const then = (last.judged ?? []).map((j) => `${j.id} v${j.version}`);
  if (now.length !== then.length || now.some((x) => !then.includes(x))) return null;
  const base = testedOn(t.root, sha, t.base);
  const named = events.findLast((e) => e._tag === "RecordNamed" && e.from === last.sha);
  const head = named?._tag === "RecordNamed" ? named.sha : last.sha;
  if (!replays(t.root, { head, base: last.base }, { head: sha, base })) return null;
  const { carried: _, ...rest } = last;
  return { ...rest, sha, base, carried: last.sha };
};

/** Where the lane's commits are: on this machine until its PR is opened. */
const homeOf = (t: OnBranch, pr: number | null): LaneHome => ({ issue: t.issue, branch: t.branch, published: pr !== null });

/** The name of the branch the lane's PRs go into and merge into. */
const baseBranchOf = (t: OnBranch) =>
  Effect.gen(function* () {
    return t.base.branch ?? (yield* (yield* Forge).defaultBranch(t.repo));
  });

/** Where `pr` goes, beside the lane's base. The default branch's name is asked for only when there is one to compare. */
const landingOf = (t: OnBranch, pr: PrInfo) =>
  Effect.gen(function* () {
    const goesInto = pr.base ?? null;
    return { goesInto, base: goesInto === null ? t.base.branch : yield* baseBranchOf(t) } satisfies Landing;
  });

/** What the owner does about a PR that goes into another branch than its lane's base. */
const pointBack = ({ base }: Landing): string => `Make it go into ${base ?? "the default branch"} on GitHub, then resume.`;

/** Where a merge goes, for a lane on another branch; nothing for the default one. */
const intoWords = (base: Base): string => (base.branch === null ? "" : ` into ${baseName(base)}`);

/**
 * The stop for PR `n`, of the lane's work or of its rule changes, once it is merged into another branch than the lane's
 * base; null for any other PR. GitHub cannot point a merged PR elsewhere and the lane cannot take another one, so the
 * owner lands the commits with a new PR and closes the lane.
 */
const mergedElsewhere = (t: OnBranch, n: number, pr: PrInfo, holds: "work" | "rules") =>
  Effect.gen(function* () {
    if (pr.state !== "merged") return null;
    const landing = yield* landingOf(t, pr);
    const wrong = wrongBranch(landing);
    if (wrong === null) return null;
    const base = landing.base ?? "the default branch";
    const close = `close this lane with \`cirak close --issue ${t.issue} --keep-issue --why "<why>"\``;
    return holds === "work"
      ? `PR #${n} is merged, but ${wrong}. If the work is not on ${base} yet, open a new PR from ${t.branch} into ${base} on GitHub and merge it. Then ${close}, and close the issue by hand once the work is on the default branch.`
      : `the rule changes' PR #${n} is merged, but ${wrong}. If the rules are not on ${base} yet, land them with a new PR from ${rulesBranchOf(t)} into ${base} on GitHub. Then ${close}, and start it again with \`cirak operator --issue ${t.issue}${t.base.branch === null ? "" : ` --base ${t.base.branch}`}\`.`;
  });

/** A PR the lane has must still be open; a lane with none has nothing to ask GitHub. */
const stillOpen = (t: OnBranch, pr: number | null) =>
  Effect.gen(function* () {
    if (pr === null) return null;
    const info = yield* (yield* Forge).pr(t.repo, pr);
    return info.state === "open" ? null : ((yield* mergedElsewhere(t, pr, info, "work")) ?? `PR #${pr} is ${info.state}`);
  });

/** After code pushes to a PR, GitHub takes a moment to show the new head. Waits up to 30 seconds for it. */
const untilHeadIs = (t: Target, pr: number, sha: string) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    for (let tries = 0; tries < 15; tries++) {
      const seen = yield* forge.pr(t.repo, pr).pipe(Effect.map((p) => p.head), Effect.orElseSucceed(() => null));
      if (seen === sha) return;
      yield* Effect.sleep("2 seconds");
    }
  });

/** How often, and how long, one `next` watches CI; the operator runs `next` again after that. */
const CI_POLL = "20 seconds";
const CI_WATCH_MS = 8 * 60_000;
/** GitHub may list a required check late. With none listed and nothing running this long into the watch, none will come. */
const CI_START_MS = 2 * 60_000;

/** What one watch ended in. Only a check that passed gives Green: a head nothing checked waits or stops. */
type Watched =
  | { readonly _tag: "Green" }
  | { readonly _tag: "Pending"; readonly names: ReadonlyArray<string> }
  | { readonly _tag: "Red"; readonly output: string }
  /** What was red here and on the base is no longer set there that way, so the watch says nothing. */
  | { readonly _tag: "Changed" }
  | { readonly _tag: "Stuck"; readonly reason: string };

/** The stop for a check, or the install, that is red on the base too: before review and at the merge. */
const mainRed = ({ name, output }: { readonly name: string; readonly output: string }, base: Base) =>
  ({
    _tag: "Stuck",
    reason: `${baseName(base, "main")} is already red: ${name} fails on ${baseName(base)} too, so the PR cannot fix it. Make it pass on ${baseName(base, "main")} (or fix its command in .cirak.toml), then resume.\n\n${output}`,
  }) satisfies Event & Watched;

/** The end of the logs of the red checks called `names`, or nothing when GitHub does not give its check runs. */
const redLogs = (t: Target, sha: string, names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const runs = yield* (yield* Forge).checkRuns(t.repo, sha).pipe(Effect.orElseSucceed(() => []));
    const ci = ciOf(runs.filter((run) => names.includes(run.name)));
    return ci._tag === "Red" ? redText(t.root, t.repo, ci.failed) : "";
  });

/** What a pass with these settings ran, for the event that records it. */
const coveredBy = ({ install, checks }: Config): Covered => ({ install, checks: checks.map(({ name, run }) => ({ name, run })) });

const sameCommand = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => a.length === b.length && a.every((word, i) => word === b[i]);

/** Whether a pass that ran `covered` ran every check set in `config`, after the same install. Order and extra checks do not matter. */
const covers = (covered: Covered, config: Config): boolean =>
  sameCommand(covered.install, config.install) &&
  config.checks.every((check) => covered.checks.some((ran) => ran.name === check.name && sameCommand(ran.run, check.run)));

/**
 * Whether one pass before review, at exactly `sha` and in the clean environment, covers every check set in `config`.
 * An older pass does not say what it ran, so it does not count.
 */
const passedClean = (events: ReadonlyArray<Event>, sha: string, config: Config): boolean =>
  events.some(
    (e) =>
      (e._tag === "ChecksPassed" || e._tag === "ExamReviewed") &&
      e.sha === sha &&
      e.clean === true &&
      e.covered !== undefined &&
      covers(e.covered, config),
  );

/** What the stop over settings that do not load tells the person to do, by where the fix is. */
const settingsAdvice = (fixIn: FixIn, base: Base): string => {
  switch (fixIn) {
    case "repo":
      return `Fix them on ${baseName(base)}, then resume.`;
    case "user":
      return `Fix ${userFile()} on this machine, then resume.`;
    case "cirak":
      return "Update çırak on this machine, then resume.";
    case "account":
      return `Add the account to ${userFile()} on this machine, or change the model on ${baseName(base)}, then resume.`;
  }
};

/**
 * The settings committed at the base commit `tip` gives, for a step that checks or merges; or the lane's stop when they
 * do not load. On another base than the default branch only what runs on the work is that commit's: the install, the
 * checks and their time limit. The rest, `ship.ask` with it, is the default branch's as it is now. A target that cannot
 * read them keeps its `config`, and `tip` is not asked.
 */
const settingsAt = (t: OnBranch, tip: () => string) =>
  Effect.gen(function* () {
    const { settingsAt: load } = t;
    if (load === undefined) return { config: t.config };
    const loaded = (sha: string, on: Base) =>
      Effect.try({ try: () => ({ config: on.branch === null ? load(sha) : load(sha, on.branch) }), catch: (e) => e }).pipe(
        Effect.catch((e) => {
          const why = (e instanceof Error ? e.message : String(e)).replace(/\.$/, "");
          const advice = settingsAdvice(e instanceof ConfigError ? e.fixIn : "repo", on);
          return Effect.succeed({ stop: { _tag: "Stuck", reason: `not merging, since the settings do not load: ${why}. ${advice}` } satisfies Event });
        }),
      );
    const read = yield* loaded(yield* tryOr(tip), t.base);
    if (t.base.branch === null || "stop" in read) return read;
    const main = yield* loaded(yield* tryOr(() => fetchBase(t.root)), MAIN);
    if ("stop" in main) return main;
    const { install, checks, within } = read.config;
    return { config: { ...main.config, install, checks, within } };
  });

/** The base commit the lane's work stands on now; its base's tip as last fetched while it has no commits. */
const standsOn = (t: OnBranch): string => {
  const saved = savedOf(t.root, t.issue);
  return saved === null ? baseTip(t.root, t.base) : testedOn(t.root, saved, t.base);
};

/**
 * The last look before a merge: a watch can take minutes, so the base is fetched and its settings are read once
 * more. `changed`: the checks or install set there now are not covered by `used`, which this merge step ran with. Any
 * other change does not hold the merge back.
 */
const lastLook = (t: OnBranch, used: Config) =>
  Effect.gen(function* () {
    const read = yield* settingsAt(t, () => fetchBase(t.root, t.base));
    return "stop" in read ? read : { changed: !covers(coveredBy(used), read.config) };
  });

/**
 * Whether the check `name`, red with the settings `used`, is still set in `config` with the same command, after the same
 * install. For a red install, no check has its name, and the install command alone decides. Unlike `covers`, this sees a
 * check that was dropped.
 */
const stillSet = (name: string, used: Config, config: Config): boolean =>
  sameCommand(used.install, config.install) &&
  used.checks
    .filter((check) => check.name === name)
    .every((check) => config.checks.some((now) => now.name === name && sameCommand(now.run, check.run)));

/**
 * The stop for `red`, which failed on the base too with the settings `used`. A commit that changes its command
 * can land while it runs, so the settings at the tip are read once more. Null when they no longer set it that way: then
 * it says nothing about the base, and the step is gone through again.
 */
const stopOnMainRed = (t: OnBranch, used: Config, red: { readonly name: string; readonly output: string }) =>
  Effect.gen(function* () {
    const read = yield* settingsAt(t, () => fetchBase(t.root, t.base));
    if ("stop" in read) return read.stop;
    return stillSet(red.name, used, read.config) ? mainRed(red, t.base) : null;
  }).pipe(orStuck((why) => `could not look at ${baseName(t.base)} again after ${red.name} failed there: ${why}`));

/** `forge`, whose status post asks `guard` first and sends nothing when it refuses. */
const guardedStatus = (forge: Forge["Service"], guard: Guard) =>
  Effect.gen(function* () {
    const { postStatus } = forge;
    if (!postStatus) return forge;
    const context = yield* Effect.context<Store | Forge>();
    const ask = guard.pipe(
      Effect.provide(context),
      Effect.mapError((e) => new ForgeError({ operation: "postStatus", why: e.why })),
    );
    return Forge.of({ ...forge, postStatus: (...args) => ask.pipe(Effect.andThen(postStatus(...args))) });
  });

/**
 * Watches the local checks joined with the GitHub checks that count. With no `[checks] github`, a repo with workflows
 * counts the required ones, and a repo with none has only its local checks. The caller has just fetched the
 * base, it has not moved since `sha` was checked, and `t.config` holds the settings at that fetch. A clean pass the
 * lane holds for `sha` is the local verdict when it covers the checks and install set now; without one the checks run
 * here, once per watch: only GitHub can make progress while we wait. A check or install that is red here is tried on
 * the base too: red there as well, the PR cannot fix it, and the watch ends stuck without waiting on GitHub,
 * or `Changed` when the base no longer sets it that way. One that gives no answer there stays the PR's red, with
 * a warning that says why.
 * A red GitHub check is not compared with main. The checks can take long, so `guard` is asked again before their status
 * is posted, right after (a post it refuses is only a warning to `reportRun`, and here it refuses the command), and
 * after the runs on the base.
 */
const watchCi = (t: OnBranch, pr: number, sha: string, events: ReadonlyArray<Event>, guard: Guard) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const asking = yield* guardedStatus(forge, guard);
    const mode = t.config.github ?? (onBase(t.root, ".github/workflows", t.base) ? "required" : "none");
    const run = yield* (
      passedClean(events, sha, t.config) ? reportRun(t.repo, sha, passedAt(sha, t.config)) : checkHead(t.root, t.repo, pr, sha, t.config)
    ).pipe(Effect.provideService(Forge, asking));
    yield* guard;
    const local = localAt([run], sha);
    const onMain = local === "red" ? yield* waitFor((stop) => redOnMain(t.root, run, t.config, stop, t.base)) : null;
    if (onMain) yield* guard;
    if (run.statusWarning) yield* Effect.logWarning(run.statusWarning);
    if (run.why) yield* Effect.logWarning(run.why);
    yield* warnRetried(retriedOf([...(run.retried ?? []), ...(onMain?.retried ?? [])]));
    if (onMain) yield* warnNotCompared(onMain.notCompared, t.base);
    if (onMain?.red) return (yield* stopOnMainRed(t, t.config, onMain.red)) ?? ({ _tag: "Changed" } satisfies Watched);
    const started = Date.now();
    for (;;) {
      const evidence = mode === "none" || !forge.githubChecks ? null :
        yield* forge.githubChecks(t.repo, pr, sha).pipe(Effect.orElseSucceed(() => null));
      const github = mode === "none" ? null : githubVerdict(evidence, mode);
      switch (joinedVerdict(local, github)) {
        case "green": return { _tag: "Green" } satisfies Watched;
        case "red": {
          const hosted = mode === "none" ? [] : redNames(evidence, mode);
          const failed = [
            ...run.results.filter((r) => r.state === "red").map((r) => r.name),
            ...hosted.map((name) => `${name} (GitHub check on PR #${pr})`),
          ];
          const logs = hosted.length ? yield* redLogs(t, sha, hosted) : "";
          return { _tag: "Red", output: `Failed: ${failed.join(", ")}${logs && `\n\n${logs}`}` } satisfies Watched;
        }
        case "stuck": return { _tag: "Stuck", reason: "Incomplete or unreadable GitHub checks on PR #" + pr } satisfies Watched;
        case "pending": {
          const waited = Date.now() - started;
          const none = local === "green" && mode === "required" ? noneRequired(evidence) : null;
          if (none !== null && waited >= (none === "idle" ? CI_START_MS : CI_WATCH_MS))
            return {
              _tag: "Stuck",
              reason: `GitHub has no required check on PR #${pr}, so nothing on GitHub says it may merge. Require a check on GitHub (branch protection), or set \`[checks] github\` to \`every\` or \`none\` in \`.cirak.toml\` on the default branch, then resume.`,
            } satisfies Watched;
          if (local === "pending" || waited >= CI_WATCH_MS)
            return { _tag: "Pending", names: [run.why ?? "waiting for selected GitHub checks"] } satisfies Watched;
          yield* Effect.sleep(CI_POLL);
        }
      }
    }
  });

/**
 * Why merging `sha` needs the owner's yes: changed files CODEOWNERS (on the base) gives to someone other than
 * çırak's own login, and changes to what judges the work. Empty when nothing does.
 */
/**
 * Whose yes the merge waits on (tea's ship gate): the files that judge the work (exam.ts), and CODEOWNERS' approval at
 * the head (codeowners.ts). `mine`: the owner already said yes in their chat. `record`: the plan's new decision record,
 * as its draft path; the owner said yes to it with the plan. A repo with no CODEOWNERS needs none.
 */
const approvalAt = (t: OnBranch, pr: number, sha: string, mine: boolean, record: string | undefined) =>
  Effect.gen(function* () {
    const text = yield* tryOr(() => CODEOWNERS_FILES.map((path) => committed(t.root, path, t.base)).find((found) => found !== null) ?? null);
    const files = yield* tryOr(() => changedFiles(t.root, sha, t.base));
    const named = record === undefined ? null : numberedAs(record, pr);
    // Only a record the PR newly adds: an edit to one already on the base still asks.
    const planned = named === null || onBase(t.root, named, t.base) ? null : named;
    const exam = mine ? [] : examReasons(files, yield* tryOr(() => diffOf(t.root, sha, t.base)), t.config.exam, planned);
    if (text === null) return { exam, approval: { _tag: "not_needed" } as const };
    const forge = yield* Forge;
    const me = yield* forge.login().pipe(Effect.mapError((e) => e.why));
    const reviews = yield* forge.reviews(t.repo, pr).pipe(Effect.mapError((e) => e.why));
    return { exam, approval: approvalOf(ownerRulesOf(text), files, me, mine, reviews, sha) };
  });

/**
 * Gives the work's draft decision record its PR's number, in one commit pushed to the PR, before anything else at the
 * merge step: every merge goes through here, so no draft name reaches the base. After a stop between the push
 * and the save, `head` is already that commit, and only the event is missing. Null: no draft, or someone else pushed.
 */
const nameDraft = (t: OnBranch, lane: Extract<Lane, { _tag: "Ship" }>, head: string, guard: Guard) =>
  Effect.gen(function* () {
    if (!(yield* tryOr(() => changedFiles(t.root, lane.sha, t.base))).some(isDraft)) return null;
    const cannot = (why: string) => ({ _tag: "Stuck", reason: `could not give the decision record its PR's number: ${why}` }) satisfies Event;
    const naming = yield* tryOr(() => nameRecord(t.root, lane.sha, lane.pr, t.base)).pipe(Effect.result);
    // A commit someone pushed may be the fix, so it is looked at before this one's problem stops the lane.
    if (naming._tag === "Failure") return head === lane.sha ? cannot(naming.failure) : null;
    const sha = naming.success;
    if (sha === lane.sha || (head !== lane.sha && head !== sha)) return null;
    if (head === lane.sha) {
      yield* guard;
      const pushed = yield* tryOr(() => saveLane(t.root, homeOf(t, lane.pr), sha)).pipe(Effect.result);
      if (pushed._tag === "Failure") return cannot(pushed.failure);
      yield* untilHeadIs(t, lane.pr, sha);
    }
    return { _tag: "RecordNamed", from: lane.sha, sha } satisfies Event;
  });

/** What one code step left: the lane, or that it waits on GitHub and `next` must be run again. */
type CodeRan = Kept | { readonly waiting: string };

/** The code steps that take the install and checks from the target's settings, and not from `settingsAt` themselves. */
const RUN_SETTINGS: ReadonlySet<Step> = new Set<Step>(["Tests", "TestFindings", "Mutate", "AnswerMutants", "Review"]);

/** `guard`: refused once this operator no longer holds the lane, or someone else has its issue; checked just before a write that leaves the machine. */
const runCode = (target: Target, kept: Kept, guard: Guard): Effect.Effect<CodeRan, unknown, Store | Forge | Lean> =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const lane = kept.lane;
    let t = onBranch(target, kept.events);
    // These run or name the repo's checks and install with the run's settings, which are the default branch's.
    if (t.base.branch !== null && RUN_SETTINGS.has(lane._tag)) {
      const on = t;
      const read = yield* settingsAt(on, () => (lane._tag === "Tests" ? fetchBase(on.root, on.base) : standsOn(on)));
      if ("stop" in read) return yield* move(t, kept, read.stop);
      const { install, checks, within } = read.config;
      // Only those: the lane moves by the rules of the run's start.
      t = { ...t, config: { ...t.config, install, checks, within } };
    }
    if (lane._tag === "Check") {
      const closed = yield* stillOpen(t, lane.pr);
      if (closed !== null) return yield* move(t, kept, { _tag: "Stuck", reason: closed });
      // Looked at before main is taken in, so a commit pushed since the owner's yes is never merged into what it covers.
      if (lane.taken !== undefined) {
        const tip = yield* tryOr(() => tipOf(t.root, homeOf(t, lane.pr))).pipe(Effect.orElseSucceed(() => null));
        if (tip !== null && tip !== lane.taken) return yield* move(t, kept, { _tag: "HeadMoved", sha: tip });
      }
      // Taking main in pushes it, once the PR is open.
      if (lane.pr !== null) yield* guard;
      const caught = yield* tryOr(() => catchUp(t.root, homeOf(t, lane.pr), t.base)).pipe(
        Effect.catch((why: string) => Effect.succeed({ _tag: "Failed", why } as const)),
      );
      switch (caught._tag) {
        case "Failed":
          return yield* move(t, kept, { _tag: "Stuck", reason: `could not take ${baseName(t.base)} into the work: ${caught.why}` });
        case "Conflicts": {
          const [first, ...rest] = caught.files;
          return yield* move(t, kept, { _tag: "MainConflicts", files: [first!, ...rest] });
        }
        case "Merged":
          if (lane.pr !== null) yield* untilHeadIs(t, lane.pr, caught.sha);
          return yield* move(t, kept, { _tag: "CaughtUp", sha: caught.sha });
        case "Current":
          break;
      }
      const head = caught.head;
      // The base commit just taken in, whatever another lane fetched since.
      const read = yield* settingsAt(t, () => testedOn(t.root, head, t.base));
      if ("stop" in read) return yield* move(t, kept, read.stop);
      const { config } = read;
      const result = yield* waitFor((stop) => checkAt(t.root, head, config, stop, t.base));
      switch (result._tag) {
        case "Green":
          return yield* move(t, kept, { _tag: "ChecksPassed", sha: head, clean: true, covered: coveredBy(config), ...retriedOf(result.retried) });
        case "Red":
          yield* warnRedNotCompared(result, t.base);
          return yield* move(t, kept, { _tag: "ChecksFailed", sha: head, output: result.output, ...retriedOf(result.retried) });
        case "MainRed": {
          yield* warnRetried(result);
          const stop = yield* stopOnMainRed(t, config, result);
          // As it was: `next` comes back to this step, which takes the base in and reads its settings.
          return stop === null ? kept : yield* move(t, kept, stop);
        }
        case "Broken":
          yield* warnRetried(result);
          return yield* move(t, kept, { _tag: "Stuck", reason: result.why });
      }
    }
    if (lane._tag === "Triage" || lane._tag === "Plan") {
      const issue = yield* forge.issue(t.repo, t.issue);
      if (!issue.open) return yield* move(t, kept, { _tag: "Stuck", reason: `issue #${t.issue} is closed` });
      return yield* move(t, kept, yield* intake(t, lane, issue));
    }
    if (lane._tag === "Review") {
      const closed = yield* stillOpen(t, lane.pr);
      if (closed !== null) return yield* move(t, kept, { _tag: "Stuck", reason: closed });
      const head = yield* tryOr(() => tipOf(t.root, homeOf(t, lane.pr))).pipe(Effect.orElseSucceed(() => null));
      if (head === null) return yield* move(t, kept, { _tag: "Stuck", reason: `the lane's commits are gone (${laneRef(t.issue)})` });
      if (head !== lane.sha) return yield* move(t, kept, { _tag: "HeadMoved", sha: head });
      const carried = yield* tryOr(() => carryOf(t, kept.events, lane)).pipe(Effect.orElseSucceed(() => null));
      if (carried !== null) return yield* move(t, kept, carried);
      const issue = yield* forge.issue(t.repo, t.issue);
      const judged = yield* review(t, lane, issue, kept);
      const base = yield* tryOr(() => testedOn(t.root, lane.sha, t.base)).pipe(Effect.orElseSucceed(() => null));
      return yield* move(t, kept, judged._tag === "ReviewPassed" && base !== null ? { ...judged, base } : judged);
    }
    if (lane._tag === "PutBack") return yield* move(t, kept, yield* restore(t, lane));
    if (lane._tag === "Publish") return yield* move(t, kept, yield* publish(t, kept, lane, guard));
    if (lane._tag === "Exam") {
      const wrote = yield* writeExam(t, lane, yield* forge.issue(t.repo, t.issue), decisionsOf(kept.events), guard);
      const next = yield* move(t, kept, wrote);
      // The PR may have been open before this version, with another list in its text.
      const { editPr } = forge;
      if (wrote._tag === "ExamLanded" && editPr)
        yield* unlessTaken(t, () => editPr(t.repo, wrote.pr, rulesPrBody(t, lane.changes))).pipe(
          Effect.catch((e) => Effect.logWarning(`kept the rule changes, but could not rewrite PR #${wrote.pr}'s text: ${e.why}`)),
        );
      return next;
    }
    if (lane._tag === "ExamReview") return yield* move(t, kept, yield* reviewExam(t, lane, yield* forge.issue(t.repo, t.issue), kept, guard));
    if (lane._tag === "ExamMerge") {
      const done = yield* mergeExam(t, lane, kept.events, guard);
      return done === null ? { waiting: `CI is pending on the rule changes' PR #${lane.pr}` } : yield* move(t, kept, done);
    }
    if (lane._tag === "Tests") {
      const issue = yield* forge.issue(t.repo, t.issue);
      return yield* move(t, kept, yield* writeTests(t, lane, issue, kept.events));
    }
    if (lane._tag === "GiveTests") return yield* move(t, kept, yield* giveTests(t, lane));
    if (lane._tag === "TestFindings") return yield* move(t, kept, yield* testFindings(t, lane, yield* forge.issue(t.repo, t.issue), kept.events));
    if (lane._tag === "Mutate" || lane._tag === "AnswerMutants") {
      const head = yield* tryOr(() => tipOf(t.root, homeOf(t, lane.pr))).pipe(Effect.orElseSucceed(() => null));
      if (head === null) return yield* move(t, kept, { _tag: "Stuck", reason: `the lane's commits are gone (${laneRef(t.issue)})` });
      if (head !== lane.sha) return yield* move(t, kept, { _tag: "HeadMoved", sha: head });
      if (lane._tag === "Mutate") return yield* move(t, kept, yield* mutateAt(t, lane, kept.events));
      return yield* move(t, kept, yield* answerMutants(t, lane, yield* forge.issue(t.repo, t.issue), kept.events));
    }
    if (lane._tag === "Ship") {
      const pr = yield* forge.pr(t.repo, lane.pr);
      if (pr.state === "closed") return yield* move(t, kept, { _tag: "Stuck", reason: `PR #${lane.pr} was closed` });
      const elsewhere = yield* mergedElsewhere(t, lane.pr, pr, "work");
      if (elsewhere !== null) return yield* move(t, kept, { _tag: "Stuck", reason: elsewhere });
      const named = pr.state === "open" ? yield* nameDraft(t, lane, pr.head, guard) : null;
      if (named !== null) return yield* move(t, kept, named);
      if (pr.head !== lane.sha) return yield* move(t, kept, { _tag: "HeadMoved", sha: pr.head });
      const main = yield* mainFor(t, lane.sha);
      const read = yield* settingsAt(t, () => main.tip);
      if ("stop" in read) return yield* move(t, kept, read.stop);
      if (main.tested !== main.tip) return yield* move(t, kept, { _tag: "MainMoved" });
      // What this step decides uses the settings just read. `t` still moves the lane, by the rules of the run's start.
      const now: OnBranch = { ...t, config: read.config };
      const ci = yield* watchCi(now, lane.pr, lane.sha, kept.events, guard);
      // Before anything else reads the base: it can have ended, and be gone, since the watch began.
      const ended = yield* endOfBase(t, guard);
      if (ended !== null) return yield* move(t, kept, ended);
      if (ci._tag === "Stuck") return yield* move(t, kept, ci);
      if (ci._tag === "Changed") return yield* move(t, kept, { _tag: "MainMoved" });
      if (ci._tag === "Red") return yield* move(t, kept, { _tag: "CiFailed", sha: lane.sha, output: ci.output });
      if (ci._tag === "Pending")
        return { waiting: `CI is pending on #${lane.pr}${ci.names.length ? `: ${ci.names.join(", ")}` : ""}` };
      const asked = yield* approvalAt(now, lane.pr, lane.sha, lane.approved, lane.brief.record).pipe(Effect.result);
      if (asked._tag === "Failure") return yield* move(t, kept, { _tag: "Stuck", reason: `could not tell whose yes the merge needs: ${asked.failure}` });
      const { exam, approval } = asked.success;
      if (approval._tag === "unknown")
        return yield* move(t, kept, { _tag: "Stuck", reason: `cannot tell whether CODEOWNERS' approval is given: it needs ${approval.wants.join("; ")}. Resume once it is.` });
      const needs = approval._tag === "missing" ? approval.wants : [];
      const [first, ...rest] = [...exam, ...needs.map((w) => `it needs ${w}`)];
      if (first !== undefined && !lane.approved) return yield* move(t, kept, { _tag: "MergeAsked", reasons: [first, ...rest] });
      if (needs.length)
        return yield* move(t, kept, { _tag: "Stuck", reason: `you said yes, and the merge still needs ${needs.join("; ")}. Resume once it has it.` });
      const last = yield* lastLook(t, now.config);
      if ("stop" in last) return yield* move(t, kept, last.stop);
      if (last.changed) return yield* move(t, kept, { _tag: "MainMoved" });
      // Read again: the watch can take minutes, and anyone can point the PR at another branch meanwhile.
      const seen = yield* forge.pr(t.repo, lane.pr);
      // The base once more too, right before the merge. Before a PR that goes elsewhere stops the lane: GitHub itself
      // points a PR at the default branch when its base branch is merged and deleted.
      const endedNow = yield* endOfBase(t, guard);
      if (endedNow !== null) return yield* move(t, kept, endedNow);
      const mergedMeanwhile = yield* mergedElsewhere(t, lane.pr, seen, "work");
      if (mergedMeanwhile !== null) return yield* move(t, kept, { _tag: "Stuck", reason: mergedMeanwhile });
      const landing = yield* landingOf(t, seen);
      const proof = readyToMerge({ pr: lane.pr, sha: lane.sha, criteria: lane.brief.criteria, judged: lane.judged, asIs: lane.asIs === true, head: seen.head, ci: ci._tag, ...main, ...landing });
      if ("not" in proof)
        return yield* move(t, kept, { _tag: "Stuck", reason: `not merging PR #${lane.pr}: ${proof.not.join("; ")}. ${wrongBranch(landing) === null ? "Resume with --recheck to check and review it again." : pointBack(landing)}` });
      const ready = proof.ready;
      const merging = once(
        t.repo,
        t.issue,
        {
          key: `merge:${ready.pr}:${ready.sha}`,
          look: forge.pr(t.repo, ready.pr).pipe(
            Effect.map((seen) => (seen.state === "merged" && seen.head === ready.sha ? seen.merged : null)),
            Effect.mapError((e) => e.why),
          ),
          send: forge.merge(t.repo, ready, now.config.ship.method).pipe(Effect.mapError((e) => e.why)),
          encode: String,
          decode: String,
        },
        guard,
      ).pipe(Effect.mapError((e) => (typeof e === "string" ? new ForgeError({ operation: "merge", why: e }) : e)));
      return yield* merging.pipe(
        Effect.flatMap((sha) => move(t, kept, { _tag: "Merged", sha })),
        // The PR's closing line is the builder's to write, and a builder can get it wrong: close the issue here too.
        // Work that is only on another branch leaves it open: the merge's comment says where it is.
        Effect.tap(() =>
          t.base.branch !== null ? Effect.void : unlessTaken(t, () => forge.closeIssue(t.repo, t.issue, "completed")).pipe(Effect.catch((e) => Effect.logWarning(`merged, but could not close the issue: ${e.why}`))),
        ),
        Effect.catchTag("ForgeError", (e) =>
          Effect.gen(function* () {
            const behind = yield* tryOr(() => !prHasMain(t.root, lane.pr, t.base)).pipe(Effect.orElseSucceed(() => false));
            return yield* move(t, kept, behind ? { _tag: "MainMoved" } : { _tag: "Stuck", reason: `merge refused: ${e.why}` });
          }),
        ),
      );
    }
    return kept;
  });

/**
 * Puts the test writer's files back as they were before the stopped round, in one commit on top of its work (tea:
 * program.ts:1343). Run again after a stop halfway, it finds them back and adds no second commit.
 */
const restore = (t: OnBranch, lane: Extract<Lane, { _tag: "PutBack" }>) =>
  Effect.gen(function* () {
    const home = homeOf(t, lane.then.pr);
    const head = yield* tryOr(() => tipOf(t.root, home));
    const sha = yield* tryOr(() => putBack(t.root, head, lane.from, lane.files, `Put the test writer's files back for #${t.issue}\n\nThe owner sent back the last round's change to them.`));
    if (sha !== head) yield* saveOurs(t, home, sha);
    return { _tag: "FilesPutBack", sha } satisfies Event;
  }).pipe(orStuck((why) => `could not put the test writer's files back: ${why}`));

/**
 * Puts a task's held tests on the lane exactly as written, in one commit on top of the earlier tasks' work. Run again
 * after a stop halfway, it finds them there and adds no second commit. Another file at a held path, from the
 * base or a round the owner accepted, is never replaced: it stays, and the event names it.
 */
const giveTests = (t: OnBranch, lane: Extract<Lane, { _tag: "GiveTests" }>) =>
  Effect.gen(function* () {
    const home = homeOf(t, null);
    const { from, files: held } = lane.held;
    const head = yield* tryOr(() => tipOf(t.root, home));
    const [first, ...rest] = yield* tryOr(() =>
      held.filter((path) => {
        const there = textAt(t.root, head, path);
        return there !== null && there !== textAt(t.root, from, path);
      }),
    );
    const files = held.filter((path) => path !== first && !rest.includes(path));
    const sha = yield* tryOr(() => putBack(t.root, head, from, files, `Tests of task ${lane.task + 1} for #${t.issue}\n\nWritten first with the others, and held back until this task.`));
    if (sha !== head) yield* saveOurs(t, home, sha);
    return { _tag: "TestsGiven", sha, files, ...(first === undefined ? {} : { kept: [first, ...rest] as const }) } satisfies Event;
  }).pipe(orStuck((why) => `could not put the tests of task ${lane.task + 1} on the lane: ${why}`));

/** Times a refused writer form is asked again: the box's wall is strict. */
const WRITER_ASKS = 2;

/** The branch the rule changes' PR is opened from. */
const rulesBranchOf = (t: OnBranch): string => `${t.branch}-rules`;

/** The rule changes, one line each with its why. */
const changeLines = (changes: ReadonlyArray<ExamChange>): string => changes.map((c) => `- ${c.path}: ${c.change} (why: ${c.why})`).join("\n");

/** The text of the rule changes' PR. */
const rulesPrBody = (t: Target, changes: ReadonlyArray<ExamChange>): string =>
  `Rule changes for #${t.issue}, landed first: they merge before any test or code for it, once the owner says yes.\n\n${changeLines(changes)}\n\nFor #${t.issue}\n`;

/** Each file of `files` as it reads at `sha`; one gone there is left out. */
const filesOf = (t: Target, sha: string, files: ReadonlyArray<string>) =>
  files.flatMap((path) => {
    const text = textAt(t.root, sha, path);
    return text === null ? [] : [{ path, text }];
  });

/**
 * The exam step (tea: stages/exam): the rule changes the plan lists, written whole by a lean writer that builds
 * nothing, committed on the base's tip by code, and opened as a PR of their own. A redo is committed on the PR's head with
 * the base's tip as a second parent, so the branch only moves forward and always holds the base. So is a new plan's first
 * version, on the branch an earlier plan left on origin. The files always start from the base's.
 */
const writeExam = (t: OnBranch, lane: Extract<Lane, { _tag: "Exam" }>, issue: Ticket, decisions: ReturnType<typeof decisionsOf>, guard: Guard) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const tip = yield* tryOr(() => {
      fetchBase(t.root, t.base);
      return baseTip(t.root, t.base);
    });
    const redo = lane.redo;
    const cwd = yield* tryOr(() => workspace(t.root, t.repo, t.issue, "Exam", { _tag: "Default", base: t.base }));
    const prompt = examPrompt({
      issue: `#${t.issue} (${issue.title})`,
      ticket: issue,
      decisions,
      base: baseName(t.base),
      changes: lane.changes,
      redo: redo === null ? null : { note: redo.note, files: filesOf(t, redo.sha, lane.changes.map((c) => c.path)) },
    });
    const ran = yield* leanRead(t, "Exam", "plan", { cwd, tools: READ_TOOLS, prompt, form: examForm }, (form) => readExam(form, lane.changes), WRITER_ASKS);
    if ("stuck" in ran) return ran.stuck;
    const files = ran.value;
    const branch = rulesBranchOf(t);
    const sha = yield* tryOr(() => {
      const before = redo === null ? fetchRules(t.root, t.issue, branch) : redo.sha;
      return commitFiles(t.root, tip, files, `Rule changes for #${t.issue}\n\n${changeLines(lane.changes)}`, before === null ? [tip] : [before, tip]);
    });
    // The lane's ref already holds the work a lane continues, which its first build needs; the writer can write these again.
    yield* lane.brief.continues ? guarded(guard) : orKeepHere(t, sha, guarded(guard));
    yield* tryOr(() => pushTo(t.root, branch, sha));
    const into = yield* baseBranchOf(t).pipe(Effect.mapError((e) => e.why));
    const look = forge.prFor(t.repo, branch).pipe(Effect.mapError((e) => e.why));
    const pr = yield* once(
      t.repo,
      t.issue,
      {
        key: `open:${branch}:${sha}`,
        look,
        send: look.pipe(
          Effect.flatMap((found) =>
            found !== null ? Effect.succeed(found) : forge.openPr(t.repo, { title: `Rule changes for #${t.issue}: ${issue.title}`, head: branch, base: into, body: rulesPrBody(t, lane.changes) }).pipe(Effect.mapError((e) => e.why)),
          ),
        ),
        encode: String,
        decode: Number,
      },
      guard,
    );
    yield* untilHeadIs(t, pr, sha);
    const [first, ...rest] = files.map((f) => f.path);
    return { _tag: "ExamLanded", pr, sha, files: [first!, ...rest] } satisfies Event;
  }).pipe(orStuck((why) => `could not land the rule changes: ${why}`));

/** Fetches the base: its tip now, and the commit of it that `sha` was tested on. */
const mainFor = (t: OnBranch, sha: string) =>
  tryOr(() => {
    fetchBase(t.root, t.base);
    return { tip: baseTip(t.root, t.base), tested: testedOn(t.root, sha, t.base) };
  });

/** The lane while its rule changes are on a PR of their own that code may move. */
type RulesLane = Extract<Lane, { _tag: "ExamReview" | "ExamMerge" }>;

/** The lane's rule files that differ between the base commits `from` and `to`. */
const rulesMoved = (t: OnBranch, lane: RulesLane, from: string, to: string): ReadonlyArray<string> =>
  changedBetween(t.root, from, to).filter((f) => lane.files.includes(f));

/** The merge of the base commit `tip` into the rule changes: `tip`'s files, with the lane's rule files on top. Moves no ref. */
const mergeIntoRules = (t: OnBranch, lane: RulesLane, tip: string): string =>
  commitFiles(t.root, tip, filesOf(t, lane.sha, lane.files), `Take ${t.base.branch ?? "main"} into the rule changes for #${t.issue}`, [lane.sha, tip]);

/**
 * The rule branch's tip on origin, when it is the merge `takeMainIntoRules` makes from the lane's commit: a run was
 * stopped between its push and the save, and only the event is missing. Null for any other tip. The merge is made again
 * from the same base commit and compared, but not by id: that holds a time. Fetches the base and the rule branch.
 */
const unsavedMerge = (t: OnBranch, lane: RulesLane) =>
  tryOr(() => {
    fetchBase(t.root, t.base);
    const head = fetchRules(t.root, t.issue, rulesBranchOf(t));
    if (head === null) return null;
    const [saved, taken] = parentsOf(t.root, head);
    if (saved !== lane.sha || taken === undefined || !movedPast(t.root, lane.sha, taken, t.base)) return null;
    if (rulesMoved(t, lane, testedOn(t.root, lane.sha, t.base), taken).length) return null;
    return contentOf(t.root, head) === contentOf(t.root, mergeIntoRules(t, lane, taken)) ? head : null;
  });

/**
 * Takes a base that moved on into the rule changes' PR. One that changed a rule file sends them back to their
 * writer; else a merge commit keeps the rule files as they are. When a stopped run already pushed such a merge and
 * GitHub still named the old head, that merge is the answer, with no second one.
 */
const takeMainIntoRules = (
  t: OnBranch,
  lane: RulesLane,
  main: { readonly tip: string; readonly tested: string },
  guard: Guard,
): Effect.Effect<Event, string | NotOurs, Store | Forge> =>
  Effect.gen(function* () {
    const unsaved = yield* unsavedMerge(t, lane);
    if (unsaved !== null) {
      yield* untilHeadIs(t, lane.pr, unsaved);
      return { _tag: "ExamCaughtUp", sha: unsaved } satisfies Event;
    }
    const moved = yield* tryOr(() => rulesMoved(t, lane, main.tested, main.tip));
    if (moved.length) return { _tag: "ExamRedo", note: `${baseName(t.base, "main")} changed ${moved.join(", ")} since. Write each change again on ${baseName(t.base, "main")}'s version.` } satisfies Event;
    const merged = yield* tryOr(() => mergeIntoRules(t, lane, main.tip));
    yield* guarded(guard);
    yield* tryOr(() => pushTo(t.root, rulesBranchOf(t), merged));
    yield* untilHeadIs(t, lane.pr, merged);
    return { _tag: "ExamCaughtUp", sha: merged } satisfies Event;
  });

/**
 * The rule changes' PR, checked and reviewed by code before the owner reads it (tea: stages/pipeline/exam-pull.ts,
 * `exam_review`): a base that moved on is taken in, so a fix there after a stop counts; then the checks at
 * its head, red back to the writer, unless it is red on the base too: then the lane stops, or the step starts over when
 * the base no longer sets that check that way; then one review against a line per change the plan lists, judged by the rules on
 * the base. A finding sends them back to the writer with it. `guard` is asked between the two: the checks can take long,
 * and the review is paid. The checks, the pass and the brief use the settings on the base commit the rule
 * changes stand on, not the run's start. A head that is çırak's own merge of the base, pushed by a run that stopped
 * before it saved the step, is saved now; any other head the lane did not leave stops it. Exported so tests can run it
 * without git.
 */
export const reviewExam = (target: Target, lane: Extract<Lane, { _tag: "ExamReview" }>, issue: Ticket, kept: Kept, guard: Guard): Effect.Effect<Event, NotOurs, Store | Forge | Lean> =>
  Effect.gen(function* () {
    const { events, before } = kept;
    const t = onBranch(target, events);
    const forge = yield* Forge;
    const pr = yield* forge.pr(t.repo, lane.pr).pipe(Effect.mapError((e) => e.why));
    if (pr.state !== "open") {
      const elsewhere = yield* mergedElsewhere(t, lane.pr, pr, "rules").pipe(Effect.mapError((e) => e.why));
      return { _tag: "Stuck", reason: elsewhere ?? `the rule changes' PR #${lane.pr} is ${pr.state}` } satisfies Event;
    }
    // A target that cannot read other settings has no git: none to know its own merge by, or to take the base from.
    if (pr.head !== lane.sha)
      return t.settingsAt !== undefined && pr.head === (yield* unsavedMerge(t, lane))
        ? ({ _tag: "ExamCaughtUp", sha: pr.head } satisfies Event)
        : ({ _tag: "Stuck", reason: `the rule changes' PR #${lane.pr} is at ${short(pr.head)}, not ${short(lane.sha)} where the lane left it. Someone changed it; resume once it is back.` } satisfies Event);
    if (t.settingsAt !== undefined) {
      const main = yield* mainFor(t, lane.sha);
      if (main.tested !== main.tip) return yield* takeMainIntoRules(t, lane, main, guard);
    }
    const read = yield* settingsAt(t, () => testedOn(t.root, lane.sha, t.base));
    if ("stop" in read) return read.stop;
    const { config } = read;
    const checked = yield* waitFor((stop) => checkAt(t.root, lane.sha, config, stop, t.base));
    yield* warnRetried(checked);
    if (checked._tag === "Red") {
      yield* warnRedNotCompared(checked, t.base);
      return { _tag: "ExamRedo", note: `the checks failed on the rule changes:\n${checked.output}` } satisfies Event;
    }
    // The base no longer sets that check that way, so it moved: the step starts over, which takes it in.
    if (checked._tag === "MainRed") return (yield* stopOnMainRed(t, config, checked)) ?? (yield* reviewExam(target, lane, issue, kept, guard));
    if (checked._tag === "Broken") return { _tag: "Stuck", reason: checked.why } satisfies Event;
    yield* guarded(guard);
    const store = yield* Store;
    const noise = noiseOf(t.issue, events, yield* store.ratings(t.repo).pipe(Effect.mapError((e) => e.why)), before);
    const pack = yield* tryOr(() =>
      packReview(t.root, {
        issue: { ...issue, number: t.issue },
        change: `the rule changes' own PR #${lane.pr}: the plan lists them, and they land before any of the issue's own work. Judge each line below against them`,
        head: lane.sha,
        criteria: examCriteria(lane.changes),
        plan: lane.brief.plan,
        deviations: [],
        decisions: decisionsOf(events),
        checks: config.checks.map((c) => c.name),
        noise,
      }, t.base),
    );
    const stop = gateReview(pack);
    if (stop !== null) return { _tag: "Stuck", reason: stop } satisfies Event;
    const brief = reviewBriefOf(pack);
    const cwd = yield* tryOr(() => workspace(t.root, t.repo, t.issue, "ExamReview", { _tag: "At", sha: lane.sha }));
    const ran = yield* leanRead(
      t,
      "ExamReview",
      "review",
      { cwd, tools: READ_TOOLS, prompt: reviewPrompt(pack), form: reviewForm },
      (form) => readSheet(form, brief),
      REVIEW_ASKS,
    );
    if ("stuck" in ran) return ran.stuck;
    const verdict = verdictOf(ran.value, lane.sha, brief);
    switch (verdict._tag) {
      case "ReviewPassed":
        return {
          _tag: "ExamReviewed",
          sha: lane.sha,
          clean: true,
          covered: coveredBy(config),
          ...(verdict.advice?.length ? { advice: verdict.advice } : {}),
        } satisfies Event;
      case "ReviewFailed":
        return {
          _tag: "ExamRedo",
          note: `${REVIEW_EXAM_REDO}${verdict.findings.map((f) => `- ${f.replace(/\n/g, "\n  ")}`).join("\n")}`,
          findings: verdict.findings,
          ...(verdict.advice?.length ? { advice: verdict.advice } : {}),
        } satisfies Event;
      default:
        return verdict;
    }
  }).pipe(orStuck((why) => `could not review the rule changes: ${why}`));

/**
 * The rule changes' merge, after the owner's yes (tea: `exam_merge`). The base is taken in first: one that changed one
 * of the rule files sends them back to their writer; else a merge commit keeps the files the owner said yes to. Then
 * the checks, GitHub's CI, and the merge, sent once. The checks are skipped only when they passed at this commit before
 * its review and that pass covers the checks and install set now. A red one goes back to the writer, unless it is red on
 * the base too: then the lane stops. The settings are the ones on the base at this step's fetch, not at the run's
 * start. When the last look finds other checks or another install there, or a red one is no longer set there that way, the
 * step starts over, which takes the base in. A head that is çırak's own merge of the base, pushed by a run that stopped
 * before it saved the step, is saved now, with the same yes; any other head stops the lane. A base that ended while the
 * checks ran is answered as its event, and nothing is merged. Null: GitHub's CI still runs.
 */
const mergeExam = (t: OnBranch, lane: Extract<Lane, { _tag: "ExamMerge" }>, events: ReadonlyArray<Event>, guard: Guard): Effect.Effect<Event | null, NotOurs, Store | Forge> =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const pr = yield* forge.pr(t.repo, lane.pr).pipe(Effect.mapError((e) => e.why));
    // Merged by hand, or by a run that stopped halfway. Rules merged elsewhere are not on the base.
    const elsewhere = yield* mergedElsewhere(t, lane.pr, pr, "rules").pipe(Effect.mapError((e) => e.why));
    if (elsewhere !== null) return { _tag: "Stuck", reason: elsewhere } satisfies Event;
    if (pr.state === "merged" && pr.merged !== null) return { _tag: "ExamMerged", sha: pr.merged } satisfies Event;
    if (pr.state === "closed") return { _tag: "Stuck", reason: `the rule changes' PR #${lane.pr} was closed` } satisfies Event;
    if (pr.head !== lane.sha)
      return pr.head === (yield* unsavedMerge(t, lane))
        ? ({ _tag: "ExamCaughtUp", sha: pr.head } satisfies Event)
        : ({ _tag: "Stuck", reason: `the rule changes' PR #${lane.pr} is at ${short(pr.head)}, not ${short(lane.sha)} that you said yes to. Someone changed it; resume once it is back.` } satisfies Event);
    const main = yield* mainFor(t, lane.sha);
    const read = yield* settingsAt(t, () => main.tip);
    if ("stop" in read) return read.stop;
    // Only for what this step decides: `t` still names the branch it pushes to.
    const now: OnBranch = { ...t, config: read.config };
    if (main.tested !== main.tip) return yield* takeMainIntoRules(t, lane, main, guard);
    const ci = yield* guarded(watchCi(now, lane.pr, lane.sha, events, guard));
    // As at the work's own merge: here, and once more right before the merge is sent.
    const ended = yield* guarded(endOfBase(t, guard));
    if (ended !== null) return ended;
    if (ci._tag === "Stuck") return ci;
    if (ci._tag === "Changed") return yield* mergeExam(t, lane, events, guard);
    if (ci._tag === "Red") return { _tag: "ExamRedo", note: `CI failed on the rule changes:\n${ci.output}` } satisfies Event;
    if (ci._tag === "Pending") return null;
    const last = yield* lastLook(t, now.config);
    if ("stop" in last) return last.stop;
    if (last.changed) return yield* mergeExam(t, lane, events, guard);
    // Read again, as at the work's own merge.
    const seen = yield* forge.pr(t.repo, lane.pr).pipe(Effect.mapError((e) => e.why));
    const endedNow = yield* guarded(endOfBase(t, guard));
    if (endedNow !== null) return endedNow;
    const mergedMeanwhile = yield* mergedElsewhere(t, lane.pr, seen, "rules").pipe(Effect.mapError((e) => e.why));
    if (mergedMeanwhile !== null) return { _tag: "Stuck", reason: mergedMeanwhile } satisfies Event;
    const landing = yield* landingOf(t, seen).pipe(Effect.mapError((e) => e.why));
    const proof = readyRules({ pr: lane.pr, sha: lane.sha, head: seen.head, ci: ci._tag, ...main, ...landing });
    if ("not" in proof) return { _tag: "Stuck", reason: `not merging the rule changes' PR #${lane.pr}: ${proof.not.join("; ")}${wrongBranch(landing) === null ? "" : `. ${pointBack(landing)}`}` } satisfies Event;
    const ready = proof.ready;
    const sha = yield* once(
      t.repo,
      t.issue,
      {
        key: `merge:${ready.pr}:${ready.sha}`,
        look: forge.pr(t.repo, ready.pr).pipe(
          Effect.map((seen) => (seen.state === "merged" && seen.head === ready.sha ? seen.merged : null)),
          Effect.mapError((e) => e.why),
        ),
        send: forge.merge(t.repo, ready, now.config.ship.method).pipe(Effect.mapError((e) => e.why)),
        encode: String,
        decode: String,
      },
      guard,
    );
    yield* tryOr(() => fetchBase(t.root, t.base));
    return { _tag: "ExamMerged", sha } satisfies Event;
  }).pipe(orStuck((why) => `could not merge the rule changes: ${why}`));


/**
 * Where the test writer may write at `sha`: `[tests] includes`, and the files there it covers, which exist. The files held
 * for `tasks` count as taken: they are not at `sha`, but come later at those paths.
 */
const boxAt = (t: Target, sha: string, tasks: ReadonlyArray<LaneTask>) => {
  const includes = t.config.tests.includes;
  const included = includedBy(includes);
  return { includes, taken: [...new Set([...filesAt(t.root, sha).filter(included), ...tasks.flatMap((task) => task.held?.files ?? [])])] };
};

/**
 * Which of `files` wait for a later task of a split plan (issue #171), each under its Property's task. A file from an
 * earlier draft that no test names goes with the last task, since code cannot tell what it needs. Pure.
 */
const heldOf = (brief: Brief, files: ReadonlyArray<string>, tests: Drafted["tests"]) => {
  if (!brief.properties.some((p) => p.task !== undefined)) return [];
  const last = buildsOf(brief);
  const taskOf = (file: string) => {
    const test = tests.find((x) => x.file === file);
    return brief.properties.find((p) => p.id === test?.property)?.task ?? last;
  };
  return brief.tasks.flatMap((_, i) => {
    const [first, ...rest] = i === 0 ? [] : files.filter((file) => taskOf(file) === i + 1);
    return first === undefined ? [] : [{ task: i + 1, files: [first, ...rest] as const }];
  });
};

/**
 * The test writer's first job (tea: test-writer/machine.ts): one test per property, written lean against the
 * lane's base, committed there by code, and run there. Each test's result is checked against its property; a surprise asks
 * the owner. The commit is saved on the lane, and the build starts from it. In a split plan the later tasks' files are
 * taken off again in a second commit on top, so the first one stays in the lane's history with every test.
 */
const writeTests = (t: OnBranch, lane: Extract<Lane, { _tag: "Tests" }>, issue: Ticket, events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const base = yield* tryOr(() => {
      fetchBase(t.root, t.base);
      return baseTip(t.root, t.base);
    });
    const box = yield* tryOr(() => boxAt(t, base, lane.brief.tasks));
    const redo = lane.redo;
    const earlier =
      redo === null
        ? null
        : {
            note: redo.note,
            files: redo.files.flatMap((path) => {
              const text = textAt(t.root, redo.sha, path);
              return text === null ? [] : [{ path, text }];
            }),
          };
    const cwd = yield* tryOr(() => workspace(t.root, t.repo, t.issue, "Tests", { _tag: "Default", base: t.base }));
    const prompt = writerPrompt({
      issue: `#${t.issue} (${issue.title})`,
      ticket: issue,
      plan: lane.brief.plan,
      base,
      on: "default",
      ...(t.base.branch !== null && { branch: baseName(t.base) }),
      properties: lane.brief.properties,
      decisions: decisionsOf(events),
      api: lane.brief.api,
      pointers: lane.brief.pointers ?? [],
      jobs: lane.brief.jobs ?? [],
      box,
      testCommand: t.config.tests.run,
      redo: earlier,
    });
    const ran = yield* leanRead(t, "Tests", "tests", { cwd, tools: READ_TOOLS, prompt, form: writerForm }, (form) => readWritten(form, lane.brief.properties, box), WRITER_ASKS);
    if ("stuck" in ran) return ran.stuck;
    const drafted = ran.value;
    // A commit on the base starts from a clean tip: re-attach every owner-redo file the draft did not
    // rewrite, so a later broken sha still holds their text for the writer's prompt.
    const carried =
      redo === null
        ? drafted.files
        : [
            ...redo.files.flatMap((path) => {
              if (drafted.files.some((f) => f.path === path)) return [];
              const text = textAt(t.root, redo.sha, path);
              return text === null ? [] : [{ path, text }];
            }),
            ...drafted.files,
          ];
    const sha = yield* tryOr(() => commitFiles(t.root, base, carried, `Tests for #${t.issue}, written first\n\nOne test per property of the plan, by çırak's test writer.${saidOf(drafted)}`));
    const tested = yield* waitFor((stop) => testsAt(t.root, sha, t.config, stop));
    if (tested._tag === "Broken") return { _tag: "Stuck", reason: `could not run the tests on ${baseName(t.base)}: ${tested.why}` } satisfies Event;
    const read = readRun(lane.brief.properties, drafted, resultsOf(tested.report, drafted.tests));
    // Carry forward every file from an owner redo, so a broken retry still shows their text on the next prompt.
    const files = [...new Set([...(redo?.files ?? []), ...drafted.files.map((f) => f.path)])];
    // A carried redo file is in the commit too, so it must load, as on the findings path (loadBroke).
    const crashed = loadBroke(tested.report, files);
    // Keep the broken draft on the lane ref so a long park + git prune still has its files for the writer's redo.
    if ("missing" in read || crashed.length > 0) {
      yield* tryOr(() => keepBrokenDraft(t.root, homeOf(t, null), sha));
      const focus = [...new Set([...drafted.files.map((f) => f.path), ...crashed])];
      return { _tag: "TestsBroke", sha, files, output: diagnosticOf(tested.report, tested.output, focus) } satisfies Event;
    }
    const [later, ...others] = heldOf(lane.brief, files, drafted.tests);
    // The writer's files are new on the base, so as they are at `base` means gone.
    const start =
      later === undefined
        ? sha
        : yield* tryOr(() =>
            putBack(t.root, sha, base, [later, ...others].flatMap((h) => h.files), `Hold back the later tasks' tests for #${t.issue}\n\nEach comes back when its task starts.`),
          );
    yield* tryOr(() => saveLane(t.root, homeOf(t, null), start));
    const [first, ...rest] = read.found;
    return {
      _tag: "TestsWritten",
      sha: start,
      // Every file in the commit, carried redo files included, so the builder's change guard covers them all.
      files,
      checked: read.checked,
      ...(first ? { found: [first, ...rest] } : {}),
      ...(later ? { held: { from: sha, tasks: [later, ...others] as const } } : {}),
    } satisfies Event;
  }).pipe(Effect.catch((why: string) => Effect.succeed({ _tag: "Stuck", reason: `could not write the tests: ${why}` } satisfies Event)));

/**
 * The test writer's job after a failed review (tea: routes.ts:332, the writer goes first, since the builder cannot add a
 * test): one test per finding, written lean on the lane's head, committed there by code, and run there. Each must fail.
 * A surprise asks the owner. The commit goes on the lane, and the fix starts from it. A redo writes on top of the last
 * tests, and may write their files again.
 */
const testFindings = (t: OnBranch, lane: Extract<Lane, { _tag: "TestFindings" }>, issue: Ticket, events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const fixing = lane.fixing;
    const home = homeOf(t, fixing.pr);
    const base = yield* tryOr(() => tipOf(t.root, home));
    const redo = lane.redo;
    const box = yield* tryOr(() => boxAt(t, base, fixing.brief.tasks));
    // Owner-redo files, plus any tests committed on the tip since that redo (an interrupted broken draft that was
    // pushed before TestsBroke was recorded): the writer may rewrite each, and the prompt shows their last text.
    // A test moved or deleted since then is gone from the tip, so its old name is not offered.
    const since =
      redo === null
        ? []
        : yield* tryOr(() => {
            const changed = new Set(changedBetween(t.root, redo.sha, base));
            return filesAt(t.root, base).filter((path) => changed.has(path)).filter(includedBy(box.includes));
          });
    const rewrite = redo === null ? [] : [...new Set([...redo.files, ...since])];
    const open = redo === null ? box : { ...box, taken: box.taken.filter((path) => !rewrite.includes(path)) };
    const earlier =
      redo === null
        ? null
        : {
            note: redo.note,
            files: rewrite.flatMap((path) => {
              const text = textAt(t.root, base, path) ?? textAt(t.root, redo.sha, path);
              return text === null ? [] : [{ path, text }];
            }),
          };
    const properties = findingProperties(fixing.problem.findings);
    const cwd = yield* tryOr(() => workspace(t.root, t.repo, t.issue, "TestFindings", { _tag: "Lane", home }));
    const prompt = writerPrompt({
      issue: `#${t.issue} (${issue.title})`,
      ticket: issue,
      plan: fixing.brief.plan,
      base,
      on: "head",
      properties,
      decisions: decisionsOf(events),
      api: null,
      pointers: fixing.brief.pointers ?? [],
      jobs: fixing.brief.jobs ?? [],
      box: open,
      testCommand: t.config.tests.run,
      redo: earlier,
    });
    const ran = yield* leanRead(t, "TestFindings", "tests", { cwd, tools: READ_TOOLS, prompt, form: writerForm }, (form) => readWritten(form, properties, open), WRITER_ASKS);
    if ("stuck" in ran) return ran.stuck;
    const drafted = ran.value;
    const sha = yield* tryOr(() => commitFiles(t.root, base, drafted.files, `Tests for the review's findings on #${t.issue}\n\nOne test per finding, by çırak's test writer, before the fix.${saidOf(drafted)}`));
    const tested = yield* waitFor((stop) => testsAt(t.root, sha, t.config, stop));
    if (tested._tag === "Broken") return { _tag: "Stuck", reason: `could not run the tests on the lane: ${tested.why}` } satisfies Event;
    const read = readRun(properties, drafted, resultsOf(tested.report, drafted.tests));
    // Carry forward every findings file already on the lane (as TestsWritten does), so a broken retry cannot drop one.
    const files = [...new Set([...rewrite, ...drafted.files.map((f) => f.path)])];
    const crashed = loadBroke(tested.report, files);
    if ("missing" in read || crashed.length > 0) {
      yield* saveOurs(t, home, sha, keepBrokenDraft);
      const focus = [...new Set([...drafted.files.map((f) => f.path), ...crashed])];
      return { _tag: "TestsBroke", sha, files, output: diagnosticOf(tested.report, tested.output, focus) } satisfies Event;
    }
    yield* saveOurs(t, home, sha);
    const [first, ...rest] = read.found;
    return {
      _tag: "TestsWritten",
      sha,
      files,
      checked: read.checked,
      ...(first ? { found: [first, ...rest] } : {}),
    } satisfies Event;
  }).pipe(orStuck((why) => `could not write the tests for the findings: ${why}`));

/**
 * The mutants that live by an answer already given on this lane: each `noise`, and each `cannot` or missed one the owner let live.
 * The mutation step does not ask about them again. Pure.
 */
const livingOf = (events: ReadonlyArray<Event>): ReadonlySet<string> => {
  const lives = new Set<string>();
  let asked: ReadonlyArray<string> = [];
  for (const e of events) {
    if (e._tag === "MutantsAnswered") {
      for (const m of e.noise) lives.add(m.mutant);
      asked = e.cannot.map((m) => m.mutant);
    }
    // Parked on missed mutants, an approve lets the missed ones live.
    if (e._tag === "MutantsMissed") asked = e.mutants;
    if (e._tag === "MutantsLive") for (const m of asked) lives.add(m);
  }
  return lives;
};

/** The mutation step at the lane's head (tea: mutation/machine.ts). The checks just passed there, so the tests are green. */
const mutateAt = (t: OnBranch, lane: Extract<Lane, { _tag: "Mutate" }>, events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const diff = yield* tryOr(() => {
      fetchBase(t.root, t.base);
      return diffOf(t.root, lane.sha, t.base);
    });
    const tests = includedBy(t.config.tests.includes);
    const spans = spansOf(addedLines(diff).filter((a) => !tests(a.path)));
    const none = { found: 0, ignored: 0, ran: 0, killed: 0, compileErrors: 0, survived: [] };
    const ran =
      spans.length === 0
        ? none
        : yield* waitFor((stop) =>
            withCopy(t.root, lane.sha, t.config, (copy) => mutateIn(copy, spans, { seed: t.issue, most: t.config.mutation.most }, t.config, stop), stop),
          );
    if ("_tag" in ran) return { _tag: "Stuck", reason: `the mutation step could not run: ${ran.why}` } satisfies Event;
    if ("broken" in ran) return { _tag: "Stuck", reason: `the mutation step could not run: ${ran.broken}` } satisfies Event;
    const living = livingOf(events);
    const survived = ran.survived.filter((m) => !living.has(m.mutant));
    return {
      _tag: "Mutated",
      sha: lane.sha,
      found: ran.found,
      ran: ran.ran,
      killed: ran.killed,
      compileErrors: ran.compileErrors,
      known: ran.survived.length - survived.length,
      survived,
    } satisfies Event;
  }).pipe(Effect.catch((why: string) => Effect.succeed({ _tag: "Stuck", reason: `the mutation step could not run: ${why}` } satisfies Event)));

/**
 * The test writer's mutants job (tea: test-writer/mutants.ts): a test, `cannot` or `noise` for each mutant that lived.
 * Code commits the tests on the lane's head and checks each kills its mutant: green on the code as it is, and its
 * mutant no longer lives when Stryker runs it again.
 */
const answerMutants = (t: OnBranch, lane: Extract<Lane, { _tag: "AnswerMutants" }>, issue: Ticket, events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const box = yield* tryOr(() => boxAt(t, lane.sha, lane.brief.tasks));
    const cwd = yield* tryOr(() => workspace(t.root, t.repo, t.issue, "AnswerMutants", { _tag: "Lane", home: homeOf(t, lane.pr) }));
    const prompt = mutantsPrompt({
      issue: `#${t.issue} (${issue.title})`,
      ticket: issue,
      head: lane.sha,
      survived: lane.survived,
      properties: lane.brief.properties,
      decisions: decisionsOf(events),
      jobs: lane.brief.jobs ?? [],
      includes: box.includes,
      taken: box.taken,
      testCommand: t.config.tests.run,
      note: lane.note,
    });
    const ran = yield* leanRead(
      t,
      "AnswerMutants",
      "tests",
      { cwd, tools: READ_TOOLS, prompt, form: mutantsForm },
      (form) => readAnswered(form, lane.survived, (files) => fileProblems(files, box)),
      WRITER_ASKS,
    );
    if ("stuck" in ran) return ran.stuck;
    const d = ran.value;
    const answered = (sha: string, files: ReadonlyArray<string>): Event => ({
      _tag: "MutantsAnswered",
      sha,
      files,
      killed: d.tests.map((x) => x.mutant),
      cannot: d.cannot,
      noise: d.noise,
    });
    if (d.tests.length === 0) return answered(lane.sha, []);
    const sha = yield* tryOr(() => commitFiles(t.root, lane.sha, d.files, `Tests that kill mutants for #${t.issue}\n\nBy çırak's test writer, one per mutant that lived.${saidOf(d)}`));
    const checked = yield* waitFor((stop) => withCopy(t.root, sha, t.config, async (copy) => {
      const tested = await testsIn(copy, t.config, stop);
      if (tested._tag === "Broken") return { broken: tested.why };
      const green = new Set(
        resultsOf(tested.report, d.tests.map((x) => ({ property: x.mutant, file: x.file, name: x.test })))
          .filter((r) => r.result === "green")
          .map((r) => r.property),
      );
      const lines = d.tests.map((x) => ({ ...placeIn(x.mutant), text: "" })).map((p) => ({ path: p.file, line: p.line, text: p.text }));
      const again = await mutateIn(copy, spansOf(lines), { seed: t.issue, most: Number.MAX_SAFE_INTEGER }, t.config, stop);
      if ("broken" in again) return { broken: again.broken };
      const lived = new Set(again.survived.map((m) => m.mutant));
      return { missed: d.tests.filter((x) => !green.has(x.mutant) || lived.has(x.mutant)).map((x) => x.mutant) };
    }, stop));
    if ("_tag" in checked) return { _tag: "Stuck", reason: `could not check the writer's tests: ${checked.why}` } satisfies Event;
    if ("broken" in checked) return { _tag: "Stuck", reason: `could not check the writer's tests: ${checked.broken}` } satisfies Event;
    const [first, ...rest] = checked.missed;
    if (first !== undefined) return { _tag: "MutantsMissed", mutants: [first, ...rest] } satisfies Event;
    yield* saveOurs(t, homeOf(t, lane.pr), sha);
    return answered(sha, d.files.map((f) => f.path));
  }).pipe(orStuck((why) => `could not answer the mutants: ${why}`));

/**
 * Puts the reviewed lane on origin and opens its PR, with the builder's summary and every deviation. A PR already open
 * from the branch (a retried Publish, or the PR of the work this lane continues) is taken, not opened twice; the latter
 * gets the new text, if a build gave one. When the branch has commits the lane lacks, such as another lane's merged PR on a
 * shared lane, the lane stops and says how to merge them, and nothing is pushed.
 */
const publish = (t: OnBranch, kept: Kept, lane: Extract<Lane, { _tag: "Publish" }>, guard: Guard) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const home = homeOf(t, null);
    const head = yield* tryOr(() => tipOf(t.root, home));
    if (head !== lane.sha) return { _tag: "Stuck", reason: `the lane moved to ${short(head)} after its review at ${short(lane.sha)}. Resume with --recheck.` } satisfies Event;
    yield* guarded(guard);
    const pushed = yield* tryOr(() => publishLane(t.root, home, lane.sha)).pipe(Effect.result);
    if (pushed._tag === "Failure") {
      const theirs = yield* tryOr(() => pushedMeanwhile(t.root, t.issue, home.branch, lane.sha)).pipe(Effect.orElseSucceed(() => null));
      if (theirs === null) return yield* Effect.fail(pushed.failure);
      return {
        _tag: "Stuck",
        reason: `${home.branch} on GitHub has commits this lane does not have: someone pushed there, or another lane's PR was merged into it. Code never overwrites them. They are saved on this machine at ${theirs}, and the lane's own work is at ${laneRef(t.issue)}. Look at them, then merge them into the lane's ref, in a checkout of this repo with no changes of its own:

git checkout --detach ${laneRef(t.issue)}
git merge ${theirs}
git update-ref ${laneRef(t.issue)} HEAD
git checkout -

If the merge conflicts, fix and commit it before you go on to the next command. Then run: cirak resume --recheck --issue ${t.issue}`,
      } satisfies Event;
    }
    const built = kept.events.findLast((e) => e._tag === "Built");
    const summary = built?._tag === "Built" ? (built.summary ?? "") : "";
    const body = prBodyOf({ summary, deviations: lane.brief.deviations, notes: lane.brief.notes ?? [] }, t.issue);
    const issue = yield* forge.issue(t.repo, t.issue).pipe(Effect.mapError((e) => e.why));
    const into = yield* baseBranchOf(t).pipe(Effect.mapError((e) => e.why));
    const look = forge.prFor(t.repo, home.branch).pipe(Effect.mapError((e) => e.why));
    const pr = yield* once(
      t.repo,
      t.issue,
      {
        key: `open:${home.branch}:${lane.sha}`,
        look,
        send: look.pipe(
          Effect.flatMap((found) =>
            found !== null
              ? Effect.succeed(found)
              : forge
                  .openPr(t.repo, { title: issue.title, head: home.branch, base: into, body })
                  .pipe(Effect.mapError((e) => e.why)),
          ),
        ),
        encode: String,
        decode: Number,
      },
      guard,
    );
    const { editPr } = forge;
    // With nothing new built there is no summary, so the PR keeps the text that describes its work.
    if (lane.brief.continues && summary !== "" && editPr)
      yield* unlessTaken(t, () => editPr(t.repo, pr, body)).pipe(Effect.catch((e) => Effect.logWarning(`pushed the work, but could not rewrite PR #${pr}'s text: ${e.why}`)));
    yield* untilHeadIs(t, pr, lane.sha);
    return { _tag: "Published", pr } satisfies Event;
  }).pipe(orStuck((why) => `could not open the PR: ${why}. Fix it, then resume.`));

/** What `next` answers: the step an agent or a person must take, or that the lane is finished. */
export type Next =
  | {
      readonly mover: "agent";
      readonly step: Step;
      /** How many events the lane holds: unchanged after a child ran means the child did not record. */
      readonly at: number;
      readonly target: T3Target;
      readonly backup: T3Target;
      readonly brief: string;
      /**
       * Set when this step may run as a follow-up in the chat of an earlier step, on the same model, so it skips the
       * startup cost and keeps what that chat already read. The operator uses it only for a child it started itself.
       */
      readonly followUp?: { readonly chatOf: Step; readonly message: string };
    }
  | {
      readonly mover: "person";
      readonly step: Step;
      readonly at: number;
      readonly ask: string;
      readonly say: ReadonlyArray<string>;
      /** How the owner can rate the last review's points. Left out when none can be rated. */
      readonly rate?: string;
    }
  | {
      readonly mover: "nobody";
      readonly step: Step;
      readonly at: number;
      readonly result: string;
      /** As above. */
      readonly rate?: string;
    }
  /** Code waits on GitHub (CI): run `next` again. */
  | { readonly mover: "wait"; readonly step: Step; readonly at: number; readonly why: string };

const stepModel: Record<AgentLane["_tag"], AgentStep> = {
  Build: "build",
  Fix: "fix",
};

/** How many issues the overlap check reads at once. */
const OVERLAP_READS = 5;

/**
 * What a waiting plan's message says about the other open lanes that plan to change its files; empty when there is
 * nothing to say. It reads GitHub, never fails, and takes at most `OVERLAP_LIMIT`: a read not done by then counts as
 * failed, and what was found before it is kept.
 */
const overlapOf = (t: Target, events: ReadonlyArray<Event>): Effect.Effect<string, never, Forge> =>
  Effect.gen(function* () {
    const planned = events.findLast((e) => e._tag === "Planned");
    const mine = comparable(planned?.files ?? []);
    if (mine.length === 0) return "";
    const forge = yield* Forge;
    if (!forge.openIssues) return uncheckedText("this forge cannot list a repo's open issues");
    // One clock for every read, so the limit holds for the whole check.
    const limit = yield* Effect.forkScoped(Effect.sleep(OVERLAP_LIMIT));
    const tooLong = Fiber.join(limit).pipe(
      Effect.andThen(Effect.fail(new ForgeError({ operation: "overlap", why: `the check took too long, so it stopped after ${OVERLAP_LIMIT / 1000} seconds` }))),
    );
    const inTime = <A>(read: Effect.Effect<A, ForgeError>) => Effect.raceFirst(tooLong, read);
    const issues = yield* inTime(forge.openIssues(t.repo));
    const others = yield* Effect.forEach(
      openLanes(issues).filter(({ number }) => number !== t.issue),
      ({ number, assignees }) =>
        inTime(forge.issue(t.repo, number)).pipe(
          Effect.match({
            onSuccess: (info): OtherLane => ({ number, assignees, ...plannedFilesIn(info.comments ?? []) }),
            onFailure: ({ why }): OtherLane => ({ number, assignees, unread: why }),
          }),
        ),
      { concurrency: OVERLAP_READS },
    );
    return overlapText(mine, others);
  }).pipe(
    Effect.scoped,
    Effect.catch(({ why }) => Effect.succeed(uncheckedText(why))),
  );

/** The test writer's files that are on the lane: each one written, without those still held: for a later or a cut task, or because another file is at the path. Pure. */
const writtenHere = (events: ReadonlyArray<Event>): ReadonlyArray<string> => {
  const held = new Set<string>();
  for (const e of events) {
    // A finding's test, or one that kills a mutant, may take the path of a cut task's test, which never came: written there, it is on the lane.
    if (e._tag === "TestsWritten" || e._tag === "TestsGiven" || e._tag === "MutantsAnswered") for (const file of e.files) held.delete(file);
    if (e._tag === "TestsWritten") for (const h of e.held?.tasks ?? []) for (const file of h.files) held.add(file);
  }
  return writtenFiles(events).filter((file) => !held.has(file));
};

const answer = (target: Target, kept: Kept) =>
  Effect.gen(function* () {
    const t = onBranch(target, kept.events);
    const { base } = t;
    const forge = yield* Forge;
    const lane = kept.lane;
    const at = kept.events.length;
    switch (lane._tag) {
      case "Build":
      case "Fix": {
        const info = yield* forge.issue(t.repo, t.issue);
        const written = writtenHere(kept.events);
        const model = t.config.agents[stepModel[lane._tag]];
        // On another branch the agent is held to that branch's checks. Ones that do not load stop the lane at its checks.
        const read = base.branch === null ? t : yield* settingsAt(t, () => standsOn(t)).pipe(Effect.orElseSucceed(() => t));
        const config = "stop" in read ? t.config : read.config;
        return {
          mover: "agent",
          step: lane._tag,
          at,
          target: targetOf(model.model, t.config.accounts),
          backup: targetOf(model.backup, t.config.accounts),
          brief: briefOf(lane, t.repo, t.issue, info, config, decisionsOf(kept.events), written, base),
          ...followUpOf(lane, t.repo, t.issue, config, decisionsOf(kept.events), info, written, base),
        } satisfies Next;
      }
      case "AwaitPlanOk": {
        const overlap = yield* overlapOf(t, kept.events);
        return {
          mover: "person",
          step: lane._tag,
          at,
          ask: ["Approve this plan?", ...(overlap ? [overlap] : []), lane.plan].join("\n\n"),
          say: ["approve", "approve --size <small or full> (change the size)", "changes --note <what to change>"],
        } satisfies Next;
      }
      case "AwaitShipOk":
        return {
          mover: "person",
          step: lane._tag,
          at,
          ask: `${lane.asIs ? `Checks passed on #${lane.pr}, which you took as it is.` : `Checks and review passed on #${lane.pr}.`}${lane.reasons.length ? ` It needs your yes because ${lane.reasons.join("; and ")}.` : ""} Merge it${intoWords(base)}?`,
          say: ["approve"],
        } satisfies Next;
      case "AwaitDecision":
        return {
          mover: "person",
          step: lane._tag,
          at,
          ask: `The review says a decision you made is wrong:\n${lane.disputes.map((d) => `- ${d}`).join("\n")}\n\nKeep your decision, or change it?`,
          say: ["approve (keep it)", "changes --note <the new decision>"],
        } satisfies Next;
      case "AwaitExamOk":
        return {
          mover: "person",
          step: lane._tag,
          at,
          ask: `The plan's rule changes are open as #${lane.pr}. They merge first, before any test or code:\n${changeLines(lane.changes)}\n\nMerge them${intoWords(base)}?`,
          say: [
            "approve",
            "changes --note <what to change>",
            "cut --note <why> --drop <listed paths, with commas> (drop those rule changes)",
            "changes --replan --note <what to plan instead> (back to planning)",
          ],
        } satisfies Next;
      case "AwaitTestsOk":
        return {
          mover: "person",
          step: lane._tag,
          at,
          ask: `The tests ${lane.fixing === null ? "written first" : "for the review's findings"} did not all do as their property says:\n${lane.found.map((f) => `- ${f.property}: ${surpriseWords(baseName(base))[f.for]}${f.why ? ` (${f.why})` : ""}`).join("\n")}\n\nBuild on them anyway, or send them back to the writer?`,
          say: [`approve (${lane.fixing === null ? "build" : "fix"} on them)`, "changes --note <what the writer should do>"],
        } satisfies Next;
      case "AwaitMutantsOk":
        return {
          mover: "person",
          step: lane._tag,
          at,
          ask: `The test writer says no test can tell these mutants apart from the code:\n${lane.cannot.map((m) => `- ${m.mutant}: ${m.why}`).join("\n")}\n\nA redo goes back to the test writer, who can only add new test files. If a test needs the code itself to change, let them live and file that change as its own issue.\n\nLet them live?`,
          say: ["approve (let them live)", "changes --note <how a new test file can tell them apart>"],
        } satisfies Next;
      case "AwaitTouchedOk":
        return {
          mover: "person",
          step: lane._tag,
          at,
          ask: `The last ${lane.problem === null ? "build" : "fix"} is saved, and waits on you. ${touchedList(lane.files)}\n\nWhich was wrong, the test or the work? Take the changed tests, or put them back and fix the work?`,
          say: ["approve (take the changed tests)", "changes --note <what the fixer should do instead>"],
        } satisfies Next;
      case "Parked":
        return {
          mover: "person",
          step: lane._tag,
          at,
          ask: `Stopped: ${lane.reason}${lane.stop ? `\n\n${stopWords(lane, lane.stop, base)}` : ""}`,
          say: lane.stop
            ? choicesOf(lane.stop, base).map((c) => c.say)
            : lane.from._tag === "AnswerMutants"
              ? ["approve (let them live)", "resume"]
              : lane.goOn === true
                ? ["approve (go on with the work as it is)", "resume"]
                : ["resume"],
        } satisfies Next;
      case "AwaitAnswer":
        return {
          mover: "person",
          step: lane._tag,
          at,
          ask: `${lane.question}${lane.options.length ? `\n\nOptions:\n${lane.options.map((o) => `- ${o}`).join("\n")}` : ""}`,
          say: ["answer --text <the answer, restated>"],
        } satisfies Next;
      case "Done":
        return {
          mover: "nobody",
          step: lane._tag,
          at,
          result: `merged #${lane.pr}${intoWords(base)} as ${short(lane.sha)}${base.branch === null ? "" : "; the issue stays open"}`,
        } satisfies Next;
      case "Closed":
        return { mover: "nobody", step: lane._tag, at, result: `closed: ${lane.reason}` } satisfies Next;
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
        return yield* Effect.die(`next stopped at the code step ${lane._tag}`);
    }
  });

/**
 * Once a lane is finished, reads what the issue's T3 children (build, fix) spent from Claude Code's logs, and keeps each
 * session once: an earlier lane on the issue may have kept some already.
 */
const keepChildSpends = (t: Target) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const forge = yield* Forge;
    const had = new Set((yield* store.spent(t.repo, t.issue)).map((s) => s.session));
    const issue = yield* forge.issue(t.repo, t.issue);
    for (const spend of childSpends(t.root, issue.url)) if (!had.has(spend.session)) yield* store.spend(t.repo, t.issue, spend);
  }).pipe(Effect.catch((e) => Effect.logWarning(`could not read the children's spend: ${e.why}`)));

/**
 * The lease the operator `id` would get on the issue's lane for `ttl`, and the revision it was read at. Only reads.
 * Refused while another holds a lease that has not run out, unless `take.operator`: the owner says the other is gone. The
 * printed command is `take` with `--take-over`, so `take` has only the flags that are still to be used.
 */
const claimable = (t: Target, id: string, take: Take, ttl = CODE_TTL) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const { lease, rev } = yield* store.lease(t.repo, t.issue);
    const got = claimOf(lease, id, Date.now(), ttl, take.operator);
    if ("held" in got)
      return yield* refuse(
        `issue #${t.issue} is run by another operator (${got.held.slice(0, 8)}) until ${new Date(got.until).toISOString()}. If that one is gone, wait for its lease to run out, or take it over now: ${operatorCommand(t.issue, { ...take, operator: true })}`,
      );
    return { lease: got.lease, rev };
  });

/**
 * Gives the issue's lane to the operator `id` for `ttl`, by its lease (lock.ts), so two operators never run one lane.
 * Refused as `claimable` says; a start's other flags are used up by now, so the printed command has only `--take-over`.
 * Answers the lease's fence.
 */
export const claim = (t: Target, id: string, takeOver: boolean, ttl = CODE_TTL) =>
  Effect.gen(function* () {
    const { lease, rev } = yield* claimable(t, id, { operator: takeOver, issue: null }, ttl);
    yield* (yield* Store).hold(t.repo, t.issue, lease, rev);
    return lease.fence;
  });

/** Whether both lists name the same people, in any order. */
const samePeople = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.every((login) => b.some(sameLogin(login))) && b.every((login) => a.some(sameLogin(login)));

/** What a start may take over, and what it does with work already on GitHub. */
type Take = {
  /** `--take-over`: the lane, from an operator on this machine that is gone. */
  readonly operator: boolean;
  /** `--take-issue`: the logins to take the issue from, without "@". null: no take-over. */
  readonly issue: ReadonlyArray<string> | null;
  /** `--fresh`, or the branch of `--continue`: only for a new lane. Missing: not chosen yet. */
  readonly work?: "fresh" | { readonly continue: string };
  /** `--base`: the branch on GitHub a new lane builds on. Missing: the default branch. */
  readonly base?: string;
};

/** The `cirak operator` command that starts issue `n`'s lane with `take`, to copy into a shell. Pure. */
const operatorCommand = (n: number, { operator, issue, work, base }: Take): string =>
  [
    `cirak operator --issue ${n}`,
    ...(operator ? ["--take-over"] : []),
    ...(issue?.length ? [`--take-issue ${issue.join(",")}`] : []),
    ...(work === undefined ? [] : work === "fresh" ? ["--fresh"] : [`--continue ${shellWord(work.continue)}`]),
    ...(base === undefined ? [] : [`--base ${shellWord(base)}`]),
  ].join(" ");

/** `text` as one shell word. A branch name may hold characters the shell would run. Pure. */
const shellWord = (text: string): string => (/^[\w./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`);

/** Refuses a start in one line: GitHub's reason may hold line breaks. */
const noStart = (t: Target, why: string) => refuse(`${notStarted(t)}: ${why}`.replace(/\s+/g, " "));

/** What a new lane's start chose: what `Started` keeps, or null when there was nothing to choose. */
type Chosen = Omit<Extract<Event, { _tag: "Started" }>, "_tag"> | null;

/** `take` without a base that is the default branch: naming that one is the same as no flag. */
const withoutMain = (t: Target, take: Take): Effect.Effect<Take, StoreError, Forge> =>
  Effect.gen(function* () {
    if (take.base === undefined) return take;
    const main = yield* (yield* Forge).defaultBranch(t.repo).pipe(Effect.catch((e) => noStart(t, `could not read the repo's default branch: ${e.why}`)));
    const { base, ...rest } = take;
    return base === main ? rest : take;
  });

/**
 * The branch `name` as a new lane's base, with its tip now. Changes nothing but the fetch of it. Refused when GitHub has
 * no such branch in `all`, when it is one of this issue's own, and when its work has ended: its newest PR was closed, or
 * it is a çırak lane's branch whose PR merged. Any other merged branch that is still there, such as `develop`, lives on.
 */
const baseNamed = (t: Target, take: Take, name: string, all: ReadonlyArray<{ readonly name: string }>) =>
  Effect.gen(function* () {
    const { newestPrFrom } = yield* Forge;
    if (!all.some((b) => b.name === name)) return yield* noStart(t, `GitHub has no branch ${name} to build it on`);
    if (laneBranch(name, t.issue) !== null) return yield* noStart(t, `${name} is this issue's own branch, so the lane cannot build on it`);
    if (!newestPrFrom) return yield* noStart(t, `this GitHub service cannot say whether the PR of ${name} has ended`);
    const pr = yield* newestPrFrom(t.repo, name).pipe(Effect.catch((e) => noStart(t, `could not read the newest PR of ${name}: ${e.why}`)));
    const { base: _, ...rest } = take;
    if (pr?.state === "closed")
      return yield* noStart(t, `the PR #${pr.number} of ${name} was closed without a merge. Reopen it first, or start on the default branch: ${operatorCommand(t.issue, rest)}`);
    if (pr?.state === "merged" && laneNamed(name) !== null)
      return yield* noStart(t, `the PR #${pr.number} of ${name} is already merged into ${pr.into}. To start on the default branch: ${operatorCommand(t.issue, rest)}`);
    const sha = yield* gitOr(() => fetchBase(t.root, baseFor(t.issue, name))).pipe(Effect.catch((e) => noStart(t, e.why)));
    return { branch: name, sha };
  });

/**
 * The branch a new lane gets and the one it builds on, or null for the issue's first name (`branchOf`), when GitHub has no branch of an earlier
 * lane on the issue and the base is the default branch. Changes nothing but the fetch of the branch to continue from or
 * to build on. Refused when the base cannot be one (`baseNamed`), or comes with a branch to continue from. Refused when GitHub cannot list the
 * branches, when there is a work branch and `take.work` does not say what to do with it (the refusal names each one with
 * its open PR, and gives the commands), and when the branch to continue from is not one of them.
 */
const chooseBranch = (t: Target, take: Take): Effect.Effect<Chosen, StoreError, Forge> =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const orStop = <A>(doing: string, call: Effect.Effect<A, ForgeError>) =>
      call.pipe(Effect.catch((e) => noStart(t, `could not ${doing}: ${e.why}`)));
    if (take.base !== undefined && typeof take.work === "object") return yield* noStart(t, "give only one of --base and --continue");
    const all = forge.branches ? yield* orStop("list the repo's branches", forge.branches(t.repo)) : [];
    const earlier = all.flatMap(({ name }) => {
      const is = laneBranch(name, t.issue);
      return is === null ? [] : [{ name, ...is }];
    });
    const work = earlier.filter((b) => !b.rules);
    const base = take.base === undefined ? undefined : yield* baseNamed(t, take, take.base, all);
    const on = base === undefined ? {} : { base };
    if (typeof take.work === "object") {
      const branch = take.work.continue;
      if (!work.some(({ name }) => name === branch))
        return yield* noStart(
          t,
          `${branch} is not a branch on GitHub with work on this issue. ${
            work.length > 0
              ? `The ones to continue from: ${work.map(({ name }) => name).join(", ")}`
              : `There is none, so start without --continue: ${operatorCommand(t.issue, { operator: take.operator, issue: take.issue })}`
          }`,
        );
      const pr = yield* orStop(`read the open PR of ${branch}`, forge.prFor(t.repo, branch));
      // The commit fetched, not the one listed: a push may have come between.
      const sha = yield* gitOr(() => fetchWork(t.root, t.issue, branch)).pipe(Effect.catch((e) => noStart(t, e.why)));
      return { branch, from: { sha, pr } };
    }
    if (earlier.length === 0) return base === undefined ? null : { branch: branchOf(t), base };
    if (work.length > 0 && take.work === undefined) {
      const named = yield* Effect.forEach(work, ({ name }) =>
        orStop(`read the open PR of ${name}`, forge.prFor(t.repo, name)).pipe(Effect.map((pr) => `${name} (${pr === null ? "no open PR" : `open PR #${pr}`})`)),
      );
      // The two do not go together, so these commands leave the base out, and say so.
      const { base: _, ...rest } = take;
      const goOn = work.map(
        ({ name }) => `To continue from ${name}${take.base === undefined ? "" : `, which cannot build on ${take.base}`}: \`${operatorCommand(t.issue, { ...rest, work: { continue: name } })}\`.`,
      );
      return yield* noStart(
        t,
        `it already has work on GitHub: ${named.join(", ")}. The owner chooses. ${goOn.join(" ")} To start fresh and leave that work as it is: \`${operatorCommand(t.issue, { ...take, work: "fresh" })}\``,
      );
    }
    return { branch: `${branchOf(t)}-${Math.max(...earlier.map((b) => b.lane)) + 1}`, ...on };
  });

/**
 * Claims the issue on GitHub for the signed-in user, by its assignee, so two people never run one issue. Succeeds only
 * once a read shows that user as the only assignee; every other end is a refusal in one line, which says so when the
 * user's own new assignment may be left on the issue. `take.issue`: the people the owner takes it from. Refused, with
 * nothing changed, unless the others assigned are exactly those. They are removed only after the comment that says so
 * is posted. `choose` runs once the right people are named and before anything is written, so its refusal changes nothing.
 * Answers what it chose, and that user's login: a local step that fails after this says who may still be assigned
 * (`afterClaim`).
 */
const claimIssue = <A>(t: Target, take: Take, choose: Effect.Effect<A, StoreError, Forge>) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const { assignees, assign, unassign } = forge;
    const stop = (why: string) => noStart(t, why);
    if (!assignees || !assign || !unassign) return yield* stop("this GitHub service cannot read or change assignees");
    const orStop = <A>(doing: string, call: Effect.Effect<A, ForgeError>) =>
      call.pipe(Effect.catch((e) => stop(`could not ${doing}: ${e.why}`)));

    const me = yield* orStop("read who is signed in to GitHub", forge.login());
    const isMe = sameLogin(me);
    const before = yield* orStop("read the issue's assignees", assignees(t.repo, t.issue));
    const mine = before.some(isMe);
    const others = before.filter((login) => !isMe(login));
    if (!samePeople(others, take.issue ?? [])) {
      // `--take-over` is kept, or its lock would refuse the printed command.
      const again = (issue: Take["issue"]) => operatorCommand(t.issue, { ...take, issue });
      const named = take.issue === null ? "" : `, not to exactly ${namesOf(take.issue)}`;
      return yield* stop(
        others.length === 0
          ? `nobody else is assigned to it on GitHub any more. Start without --take-issue: ${again(null)}`
          : `it is assigned to ${namesOf(others)} on GitHub${named}. Only if the owner wants to take it from them: ${again(others)}`,
      );
    }
    const chosen = yield* choose;
    const claimed = { me, chosen };
    if (mine && others.length === 0) return claimed;

    const maybeLeft = `@${me} may still be assigned to it`;
    /** Refuses, after it removes the assignment this start added; one that was there before stays. */
    const undo = (why: string) =>
      Effect.gen(function* () {
        if (mine) return yield* stop(why);
        const removed = yield* unassign(t.repo, t.issue, [me]).pipe(Effect.result);
        return yield* stop(
          removed._tag === "Success" ? why : `${why}. Could not remove your own assignment either: ${removed.failure.why}. ${maybeLeft}`,
        );
      });
    /** Refuses after a failed assign call. GitHub may have applied it all the same, so this reads back first. */
    const notAssigned = (e: ForgeError) =>
      Effect.gen(function* () {
        const why = `could not assign it to you: ${e.why}`;
        const now = yield* assignees(t.repo, t.issue).pipe(
          Effect.catch((read) => stop(`${why}. Could not read the assignees back either: ${read.why}. ${maybeLeft}`)),
        );
        return yield* now.some(isMe) ? undo(why) : stop(why);
      });
    if (!mine) yield* assign(t.repo, t.issue, me).pipe(Effect.catch(notAssigned));
    const after = yield* assignees(t.repo, t.issue).pipe(Effect.catch((e) => undo(`could not read the assignees back: ${e.why}`)));
    const late = after.filter((login) => !isMe(login) && !others.some(sameLogin(login)));
    if (late.length > 0) return yield* undo(`${namesOf(late)} was assigned at the same time. Look at who has it, then start again`);
    if (!after.some(isMe))
      return yield* undo(`GitHub did not accept the assignment to @${me}, most likely because that account has no write access to the repo`);
    if (others.length === 0) return claimed;

    yield* forge
      .comment(t.repo, t.issue, `${OWN_COMMENT}@${me} took this issue over from ${namesOf(others)}.`)
      .pipe(Effect.catch((e) => undo(`could not post the comment that says who took it over: ${e.why}`)));
    // The take-over is on record from here on, so the user stays assigned whatever comes next, and a refusal says so.
    const orStay = <A>(doing: string, call: Effect.Effect<A, ForgeError>) =>
      call.pipe(Effect.catch((e) => stop(`could not ${doing}: ${e.why}. @${me} is still assigned to it`)));
    yield* orStay(`remove ${namesOf(others)} from it`, unassign(t.repo, t.issue, others));
    const last = yield* orStay("read the assignees back after the take-over", assignees(t.repo, t.issue));
    if (last.length !== 1 || !last.every(isMe))
      return yield* stop(`after the take-over it is assigned to ${last.length === 0 ? "nobody" : namesOf(last)}, not to @${me} alone`);
    return claimed;
  });

/**
 * Runs the local steps of a start that has claimed the issue for `me`. The assignment stays when they fail, so the
 * refusal says so, in one line, after `failed`: what did and did not happen. The reason comes last: it may end in a
 * command to copy.
 */
const afterClaim = <A, R>(me: string, failed: string, local: Effect.Effect<A, StoreError | ForgeError, R>) =>
  local.pipe(Effect.catch((e) => refuse(`${failed}, and @${me} may still be assigned to it: ${e.why}`.replace(/\s+/g, " "))));

const notStarted = (t: Target) => `did not start a lane on issue #${t.issue}`;
const startedBut = (t: Target, but: string) => `started a new lane on issue #${t.issue}, at triage, but ${but}`;

/** Keeps what the start chose as the new lane's first event, then puts the commits it continues from on the lane's ref. */
const keepChosen = (t: Target, me: string, kept: Kept, chosen: NonNullable<Chosen>, failed: string) =>
  Effect.gen(function* () {
    yield* afterClaim(me, failed, move(t, kept, { _tag: "Started", ...chosen }));
    // Only after the event: of two starts at once, the one the ledger refused must not move the other's ref.
    const { from } = chosen;
    if (from) yield* afterClaim(me, startedBut(t, "could not save the commits it continues from"), gitOr(() => keepHere(t.root, t.issue, from.sha)));
  });

/**
 * Starts a new lane, for the operator `id`, on an issue whose last lane was closed with `--keep-issue`. The closed
 * lane's events stay in the issue's history, and its saved commits move to a ref of their own. Refused before
 * `Restarted` is kept, the lane is still Closed. The lock comes last, and is taken also from the closed lane's operator,
 * which may still hold it: of two starts at once, the ledger refuses one before it can take the other's lock. When only
 * the lock fails, the new lane is there, and the refusal says so. The lane's own branch is kept after `Restarted`, which
 * ends the events before it; when that fails, the next start asks again.
 */
const restart = (t: Target, id: string, kept: Kept, take: Take) =>
  Effect.gen(function* () {
    const { me, chosen } = yield* claimIssue(t, take, chooseBranch(t, take));
    const begin = Effect.gen(function* () {
      const k = (yield* (yield* Store).history(t.repo, t.issue)).filter((e) => e._tag === "Restarted").length + 1;
      const saved = yield* gitOr(() => keepClosed(t.root, t.issue, k)).pipe(
        Effect.catch((e) => refuse(`could not keep the closed lane's commits: ${e.why}`)),
      );
      const begun = yield* move(t, kept, { _tag: "Restarted" }, saved && `The closed lane's commits are kept at \`${saved.ref}\`, on the machine it ran on.`);
      if (saved)
        yield* gitOr(() => dropLane(t.root, t.issue, saved.sha)).pipe(
          Effect.catch((e) => Effect.logWarning(`started a new lane, but could not remove the closed lane's ref ${laneRef(t.issue)}: ${e.why}`)),
        );
      return begun;
    });
    const begun = yield* afterClaim(me, notStarted(t), begin);
    if (chosen !== null) yield* keepChosen(t, me, begun, chosen, startedBut(t, "could not keep its branch"));
    yield* afterClaim(me, startedBut(t, "could not take its lock"), claim(t, id, true));
  });

/**
 * Starts a lane: claims the issue on GitHub, then gives the local lane to the operator `id`, so a refused claim leaves
 * the lock as it was. The lock is looked at before that, so a lane another operator holds changes nothing on GitHub.
 * `id` null: started by hand. Then only the issue is claimed, and only when the lane has no steps yet. A lane closed
 * with `--keep-issue` starts over, but only for an operator (`restart`). Any other lane that has ended stays so and
 * claims no issue: its assignee is history. A new lane first settles its branch and its base (`chooseBranch`), and keeps it before the
 * lock is taken, so of two starts at once the ledger refuses one. A refusal's `why` is the one line shown.
 */
export const start = (
  t: Target,
  id: string | null,
  asked: Take,
): Effect.Effect<void, StoreError | ForgeError, Store | Forge> =>
  Effect.gen(function* () {
    const kept = yield* (yield* Store).read(t.repo, t.issue, rulesOf(t.config));
    const { lane, events } = kept;
    const take = yield* withoutMain(t, asked);
    if (id !== null && lane._tag === "Closed" && lane.keepIssue) return yield* restart(t, id, kept, take);
    const ended = lane._tag === "Done" || lane._tag === "Closed";
    const begins = events.length === 0;
    if (!begins && (take.work !== undefined || take.base !== undefined)) {
      const { work: _, base: __, ...rest } = take;
      return yield* noStart(t, `it already has one here, at ${lane._tag}, and --fresh, --continue and --base are only for a new lane. Run it without them: ${operatorCommand(t.issue, rest)}`);
    }
    if (id !== null) yield* claimable(t, id, take);
    const claimed = !ended && (id !== null || begins) ? yield* claimIssue(t, take, begins ? chooseBranch(t, take) : Effect.succeed(null)) : null;
    const chosen = claimed?.chosen ?? null;
    if (claimed !== null && chosen !== null) yield* keepChosen(t, claimed.me, kept, chosen, notStarted(t));
    if (id === null) return;
    const lock = claim(t, id, take.operator);
    yield* claimed === null ? lock : afterClaim(claimed.me, chosen === null ? notStarted(t) : startedBut(t, "could not take its lock"), lock);
  });

/** Lets the lane go, if `id` holds it. */
const release = (t: Target, id: string) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const { lease, rev } = yield* store.lease(t.repo, t.issue);
    if (lease?.holder === id) yield* store.hold(t.repo, t.issue, { holder: null, until: 0, fence: lease.fence }, rev);
  });

/** Renews the lease `id` got under `fence`, for `ttl`. Answers false, and writes nothing, once the lease is not its own. */
const renew = (t: Target, id: string, fence: number, ttl: number) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const { lease, rev } = yield* store.lease(t.repo, t.issue);
    if (!isOwn(lease, id, fence)) return false;
    yield* store.hold(t.repo, t.issue, { ...lease, until: Date.now() + ttl }, rev);
    return true;
  });

/** Renews the lease every third of `ttl` until it is not `id`'s own. A round that fails says why, and the next one still comes. */
const keepRenewing = (t: Target, id: string, fence: number, ttl: number) =>
  Effect.gen(function* () {
    let own = true;
    while (own) {
      yield* Effect.sleep(ttl / 3);
      own = yield* renew(t, id, fence, ttl).pipe(
        Effect.catchCause((cause) => {
          const why = Cause.squash(cause);
          return Effect.logWarning(`could not renew the lock on issue #${t.issue}'s lane, trying again: ${why instanceof Error ? why.message : String(why)}`).pipe(Effect.as(true));
        }),
      );
    }
  });

/**
 * `store`, but it keeps no event once the lease `id` got under `fence` is not its own: another operator has the lane, or
 * had it. A lease that only ran out still keeps the event, so a finished step is not lost.
 */
const whileOwn = (store: Store["Service"], id: string, fence: number): Store["Service"] =>
  Store.of({
    ...store,
    append: (repo, issue, kept, event, rules) =>
      Effect.gen(function* () {
        const { lease } = yield* store.lease(repo, issue);
        if (!isOwn(lease, id, fence))
          return yield* refuse(`did not keep ${event._tag}: this operator no longer holds issue #${issue}'s lane: ${lostWhy(lease, id, Date.now())}. Stop here.`);
        return yield* store.append(repo, issue, kept, event, rules);
      }),
  });

/** Refused when `id` no longer holds the lane under `fence`: another operator took it, and this one must write nothing more. */
const stillHolds = (t: Target, id: string, fence: number) =>
  Effect.gen(function* () {
    const { lease } = yield* (yield* Store).lease(t.repo, t.issue);
    const at = Date.now();
    if (!holds(lease, id, fence, at)) return yield* refuse(`this operator no longer holds issue #${t.issue}'s lane: ${lostWhy(lease, id, at)}. Stop here.`);
  });

/**
 * What the end of the lane's base `name` does to the lane: BaseMoved once the base's work is in the default branch, Stuck
 * when it ended any other way, or null while it lives. A çırak lane's branch ends at its merge, since çırak deletes no
 * branch. Any other one, such as `develop`, can merge often, so it ends only when it is also gone. The proof of the move
 * is GitHub's: the base's newest PR merged into the default branch, with every commit of the base that the lane holds.
 */
const baseEnd = (t: OnBranch, name: string) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const { newestPrFrom } = forge;
    const stop = (what: string) => ({ _tag: "Stuck", reason: `this lane builds on ${name}, and ${what}, then resume, or close this lane.` }) satisfies Event;
    if (!newestPrFrom) return yield* refuse(`this GitHub service cannot say whether the PR of ${name} has ended`);
    const pr = yield* newestPrFrom(t.repo, name);
    if (pr?.state === "open") return null;
    if (pr?.state === "closed") return stop(`its PR #${pr.number} was closed without a merge. Reopen that PR`);
    const here = yield* gitOr(() => onOrigin(t.root, name));
    if (here && (pr === null || laneNamed(name) === null)) return null;
    if (pr === null) return stop("that branch is gone from GitHub with no merged PR. Bring the branch back");
    const main = yield* forge.defaultBranch(t.repo);
    if (pr.into !== main) return stop(`its PR #${pr.number} was merged into ${pr.into}, not into ${main}. Get that work into ${main} with a new PR from ${name}`);
    const held = yield* gitOr(() => lastHeld(t.root, t.issue, t.base, pr.number));
    if (held === null)
      return stop(`this lane holds commits of it that its merged PR #${pr.number} did not have. Get them into ${main} with a new PR from ${name}`);
    return { _tag: "BaseMoved", from: name, pr: pr.number, held } satisfies Event;
  });

/** Points the lane's open PRs, its work's and its rule changes', at the default branch. One that goes there already is left. */
const pointAtMain = (t: OnBranch) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const main = yield* forge.defaultBranch(t.repo);
    for (const branch of [t.branch, rulesBranchOf(t)]) {
      const pr = yield* forge.prFor(t.repo, branch);
      if (pr === null || (yield* forge.pr(t.repo, pr)).base === main) continue;
      if (!forge.retargetPr) return yield* refuse(`this GitHub service cannot point PR #${pr} at ${main}`);
      yield* forge.retargetPr(t.repo, pr, main);
    }
  });

/**
 * What the end of the lane's base does to the lane (`baseEnd`), with its PRs already pointed at the default branch when it
 * moves there; null while the base lives. A lane on the default branch asks GitHub nothing. The caller keeps the event
 * last, so a run that stopped between the two does it again. Fails when GitHub cannot be read.
 */
const endOfBase = (t: OnBranch, guard: Guard) =>
  Effect.gen(function* () {
    if (t.base.branch === null) return null;
    const event = yield* baseEnd(t, t.base.branch);
    if (event === null) return null;
    yield* guard;
    if (event._tag === "BaseMoved") yield* pointAtMain(t);
    return event;
  });

/**
 * Looks at the base of a lane on another branch, and moves the lane when that base has ended (`endOfBase`). A lane that
 * ended or stopped asks GitHub nothing. A read that fails leaves the lane as it is, for the next run.
 */
const followBase = (target: Target, kept: Kept, guard: Guard) =>
  Effect.gen(function* () {
    if (kept.lane._tag === "Done" || kept.lane._tag === "Closed" || kept.lane._tag === "Parked") return kept;
    const t = onBranch(target, kept.events);
    const event = yield* endOfBase(t, guard);
    return event === null ? kept : yield* move(t, kept, event);
  });

/**
 * Runs code steps until an agent or a person must act, and says what that is. `operator`: the id of the operator
 * running it, which must hold the lane; null when the owner runs it by hand. While code runs, the lease lives `ttl`
 * milliseconds and is renewed every third of that, however long a step's commands take and also after a renewal failed;
 * when an agent or a person has the step, it is held for as long as they may take. Once another operator took the lane,
 * no step keeps its event, so none leaves a comment or a label. Who has the issue on GitHub is read before each step it
 * runs or hands out, and again after the checks of a merge or of the rule changes' review: it fails once someone else
 * does (`stillOurs`). A lane that has ended is not asked about. Before each of those steps, a lane on another branch looks
 * at what became of it (`followBase`), and the two merges look again after their wait (`endOfBase`).
 */
export const next = (t: Target, operator: string | null = null, ttl = CODE_TTL) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const forge = yield* Forge;
    const fence = operator === null ? null : yield* claim(t, operator, false, ttl);
    const renewing = operator === null || fence === null ? null : yield* Effect.forkChild(keepRenewing(t, operator, fence, ttl));
    const own = operator === null || fence === null ? store : whileOwn(store, operator, fence);
    const holding = operator === null || fence === null ? Effect.void : stillHolds(t, operator, fence);
    const guard: Guard = holding.pipe(Effect.andThen(stillOurs(t)));
    let kept = yield* store.read(t.repo, t.issue, rulesOf(t.config));
    if (kept.events.length === 0) {
      yield* stillOurs(t);
      yield* forge
        .setLabel(t.repo, t.issue, labelOf(kept.lane), LABEL_PREFIX)
        .pipe(Effect.catch((e) => Effect.logWarning(`could not label the issue: ${e.why}`)));
    }
    let waiting: string | null = null;
    for (;;) {
      kept = yield* followBase(t, kept, guard).pipe(Effect.provideService(Store, own));
      if (moverOf(kept.lane) !== "code") break;
      yield* guard;
      const ran = yield* runCode(t, kept, guard).pipe(Effect.provideService(Store, own));
      if ("waiting" in ran) {
        waiting = ran.waiting;
        break;
      }
      kept = ran;
    }
    if (renewing !== null) yield* Fiber.interrupt(renewing);
    const mover = moverOf(kept.lane);
    yield* mover === "agent" || mover === "person" ? guard : holding;
    if (mover === "nobody") yield* keepChildSpends(t);
    yield* cleanUp(t, kept.lane);
    if (operator !== null) yield* mover === "nobody" ? release(t, operator) : claim(t, operator, false, waiting === null ? WAIT_TTL : ttl);
    if (waiting !== null) return { mover: "wait", step: kept.lane._tag, at: kept.events.length, why: waiting } satisfies Next;
    const answered: Next = yield* answer(t, kept);
    return answered.mover === "person" || answered.mover === "nobody" ? { ...answered, ...rateHint(t.issue, kept.events) } : answered;
  });

const refuse = (why: string) => Effect.fail(new StoreError({ why }));

/** An agent's result for the step it ran. Refused unless the lane is at that step and the event is one it takes. */
export const record = (t: Target, step: string, event: Event) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const kept = yield* store.read(t.repo, t.issue, rulesOf(t.config));
    if (kept.lane._tag !== step) return yield* refuse(`the lane is at ${kept.lane._tag}, not ${step}`);
    const allowed: ReadonlyArray<string> | undefined = (agentEvents as Record<string, ReadonlyArray<string>>)[step];
    if (!allowed?.includes(event._tag))
      return yield* refuse(`${step} records one of ${allowed?.join(", ") ?? "nothing"}`);
    return (yield* move(t, kept, event)).lane;
  });

const gitOr = <A>(f: () => A) => Effect.try({ try: f, catch: (e) => new StoreError({ why: e instanceof Error ? e.message : String(e) }) });

/**
 * The lane's branch on origin: Publish pushes the reviewed work here, and opens the PR from it. `events`: the lane's own.
 * It is the one its start kept (Started), else the issue's first name.
 */
export const branchOf = (t: Target, events: ReadonlyArray<Event> = []): string => {
  const started = events.find((e) => e._tag === "Started");
  return started?._tag === "Started" ? started.branch : `${t.config.prefix}cirak-${t.issue}`;
};

/** What moved the lane to the default branch, or undefined. */
const movedIn = (events: ReadonlyArray<Event>) => events.find((e) => e._tag === "BaseMoved");

/** The lane's base branch now, from its own events; null: the default branch. */
export const baseOf = (events: ReadonlyArray<Event>): string | null => {
  if (movedIn(events)) return null;
  const started = events.find((e) => e._tag === "Started");
  return started?._tag === "Started" ? (started.base?.branch ?? null) : null;
};

const onBranch = (t: Target, events: ReadonlyArray<Event>): OnBranch => {
  const moved = movedIn(events);
  return { ...t, branch: branchOf(t, events), base: moved ? baseAfter(t.issue, moved.held) : baseFor(t.issue, baseOf(events)) };
};

/** Where the copy of the lane's current step starts: what `cirak workspace` passes to `workspace`. */
export const placeFor = (target: Target, { lane, events }: Kept): Place => {
  const t = onBranch(target, events);
  if (lane._tag === "Fix") return { _tag: "Lane", home: homeOf(t, lane.pr) };
  return lane._tag === "Build" && (lane.task > 0 || lane.brief.tests !== null || lane.brief.continues !== undefined)
    ? { _tag: "Lane", home: homeOf(t, null) }
    : { _tag: "Default", base: t.base };
};

/** The issue and lane in a çırak branch's name (`laneBranch`), or null for any other branch. Pure. */
const laneNamed = (name: string): { readonly issue: string; readonly lane: number; readonly rules: boolean } | null => {
  const [, issue, lane, rules] = /cirak-(\d+)(?:-(\d+))?(-rules)?$/.exec(name) ?? [];
  return issue === undefined ? null : { issue, lane: Number(lane ?? 1), rules: rules !== undefined };
};

/**
 * Which of issue `n`'s lanes the branch `name` is from, or null when it is not one of the issue's: `cirak-<n>` is lane 1,
 * and `cirak-<n>-<k>` is lane k. `rules`: the branch of its rule changes (`rulesBranchOf`), which holds no work. Any text
 * may come before, since the prefix can come from each person's own settings. Pure.
 */
const laneBranch = (name: string, n: number): { readonly lane: number; readonly rules: boolean } | null => {
  const named = laneNamed(name);
  return named?.issue === String(n) ? { lane: named.lane, rules: named.rules } : null;
};

/** One open issue çırak works on, as GitHub shows it. */
export type WhoRow = {
  readonly number: number;
  readonly title: string;
  readonly assignees: ReadonlyArray<string>;
  readonly unassigned: boolean;
  /** The issue's label, without `cirak:`. */
  readonly step: string;
  readonly pr: { readonly number: number; readonly url: string } | null;
  /** GitHub's "updated" time for the issue: anyone's comment moves it. */
  readonly changed: string;
};

/** The labels, without the prefix, of a lane that has ended. */
const ENDED_STEPS: ReadonlyArray<string> = ["done", "closed"];

/** The open issues whose lane has not ended, each with its step: the issue's label, without `cirak:`. */
const openLanes = (issues: ReadonlyArray<OpenIssue>): ReadonlyArray<OpenIssue & { readonly step: string }> =>
  issues.flatMap((issue) => {
    const step = issue.labels
      .filter((label) => label.startsWith(LABEL_PREFIX))
      .map((label) => label.slice(LABEL_PREFIX.length))
      .find((name) => !ENDED_STEPS.includes(name));
    return step === undefined ? [] : [{ ...issue, step }];
  });

/**
 * The PR of issue `n`'s newest lane that has one: its own, else its rule changes' (`laneBranch`). A fork's branch is
 * ignored: anyone names those.
 */
const prOfIssue = (prs: ReadonlyArray<OpenPr>, n: number): WhoRow["pr"] => {
  const [pr] = prs
    .flatMap((pr) => {
      const is = pr.own ? laneBranch(pr.branch, n) : null;
      return is === null ? [] : [{ ...pr, ...is }];
    })
    .sort((a, b) => b.lane - a.lane || Number(a.rules) - Number(b.rules));
  return pr ? { number: pr.number, url: pr.url } : null;
};

/** Every open issue whose lane has not ended, last changed first. Read from GitHub alone, so other machines' lanes show too. */
export const who = (repo: Repo): Effect.Effect<ReadonlyArray<WhoRow>, ForgeError, Forge> =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    if (!forge.openIssues || !forge.openPrs)
      return yield* new ForgeError({ operation: "who", why: "this forge cannot list a repo's open issues and PRs" });
    const issues = yield* forge.openIssues(repo);
    const prs = yield* forge.openPrs(repo);
    return openLanes(issues)
      .map(
        ({ number, title, assignees, step, changed }): WhoRow => ({
          number,
          title,
          assignees,
          unassigned: assignees.length === 0,
          step,
          pr: prOfIssue(prs, number),
          changed,
        }),
      )
      .sort((a, b) => Date.parse(b.changed) - Date.parse(a.changed));
  });

/**
 * Saves the copy's HEAD on the lane, for the agent that made it. Refused for a copy that is not the project's own
 * worktree: its commits are elsewhere.
 */
const saveFrom = (t: OnBranch, at: string, pr: number | null) =>
  Effect.gen(function* () {
    const head = yield* gitOr(() => headOf(at));
    if (!(yield* gitOr(() => inProject(t.root, head))))
      return yield* refuse(`your copy's commit ${short(head)} is not in the project's git: work in the copy \`cirak workspace\` gives`);
    yield* saveOurs(t, homeOf(t, pr), head, saveLane, "agent").pipe(Effect.mapError((e) => (typeof e === "string" ? new StoreError({ why: e }) : e)));
  });

/**
 * The paths whose change stops the lane that the copy's HEAD changes since `from`, the lane's head before this round, as
 * the event's `touched`: the lane then waits on the owner. They are the ones the brief names: the test writer's files on
 * the lane, of any round, and the paths held for a task. A deviation that names one changes nothing.
 */
const touchedIn = (at: string, from: string, brief: Brief, events: ReadonlyArray<Event>) =>
  gitOr(() => {
    const [first, ...rest] = changedSince(at, from, [...writtenHere(events), ...heldPaths(brief.tasks).map((h) => h.path)]);
    return first === undefined ? {} : { touched: { files: [first, ...rest] as const, from } };
  });

/**
 * Refuses to count a build as done while its task's own test is off the lane: another file was at the test's path
 * (TestsGiven, `kept`), and commit `sha` has the writer's exact text in no file of the same folder that the test command
 * covers. Read here and not in the lane's replay, so older lanes still replay. `cwd`: any folder of the project's git.
 */
const ownTestsOn = (t: Target, cwd: string, lane: Extract<Lane, { _tag: "Build" }>, sha: string) =>
  Effect.gen(function* () {
    const held = lane.brief.tasks[lane.task]?.held;
    if (held === undefined) return;
    const off = yield* gitOr(() => {
      const tests = filesAt(cwd, sha).filter(includedBy(t.config.tests.includes));
      return held.files.filter((path) => {
        const text = textAt(cwd, held.from, path);
        return text === null || !tests.some((file) => dirname(file) === dirname(path) && textAt(cwd, sha, file) === text);
      });
    });
    if (off.length > 0)
      return yield* refuse(
        `task ${lane.task + 1} does not count as built: its own test is not in ${short(sha)}, because another file is at its path. For each of these, print the test, add that exact text in a new test file in the same folder, at a path the test command covers (${t.config.tests.includes.join(", ")}), and leave the other file as it is. Commit, then again:\n${off.map((path) => `- ${path}: \`git show ${held.from}:${path}\``).join("\n")}`,
      );
  });

const mergeFirst = (base: Base) => `${baseName(base)} is not merged in yet: run \`git merge ${mergeRefOf(base)}\`, resolve, commit, then again`;

/**
 * A builder is done: code saves its copy's commits on the lane, on this machine. After a split plan's last task, or a
 * plan built as one, it keeps Built with the report's summary, for the PR that Publish opens once checks and review
 * pass; after an earlier task it keeps TaskBuilt, and the next task's builder starts from the lane. `at` is the
 * builder's copy. With nothing new committed, the first task asks the owner (BuiltNothing); a later one counts as built
 * by the tasks before it, and its checks and review still judge it. Either way a task whose own test is still off the lane is
 * refused (`ownTestsOn`). The first task of a lane that continues existing work
 * is refused until the base is merged in; that merge alone is nothing new, but it is saved.
 */
export const built = (t: Target, at: string, report: Report) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const forge = yield* Forge;
    const kept = yield* store.read(t.repo, t.issue, rulesOf(t.config));
    const lane = kept.lane;
    if (lane._tag !== "Build") return yield* refuse(`the lane is at ${lane._tag}, not Build`);
    const { base } = onBranch(t, kept.events);
    const dirty = yield* gitOr(() => uncommitted(at));
    if (dirty.length > 0) return yield* refuse(`commit your changes first:\n${dirty.join("\n")}`);
    const keepBuilt = (report: Report, touched: Effect.Success<ReturnType<typeof touchedIn>> = {}) => {
      const rest = { ...said(report), ...touched };
      const event: Event = lane.task < buildsOf(lane.brief) - 1 ? { _tag: "TaskBuilt", ...rest } : { _tag: "Built", summary: report.summary, ...rest };
      return move(t, kept, event).pipe(Effect.map((after) => after.lane));
    };
    let touched: Effect.Success<ReturnType<typeof touchedIn>> = {};
    if (lane.task === 0 && lane.brief.tests === null && !lane.brief.continues) {
      // No test writer ran, so there is no file of its to change.
      if ((yield* gitOr(() => aheadOfBase(at, base))) === 0) return yield* refuse(`nothing is committed on top of ${baseName(base)}`);
    } else {
      const tip = yield* gitOr(() => tipOf(t.root, homeOf(onBranch(t, kept.events), null)));
      const first = lane.task === 0 ? lane.brief.continues : undefined;
      const what = lane.task > 0 ? "the lane's latest commits" : first ? `the commits of ${first.branch}` : "the tests' commit";
      if (!(yield* gitOr(() => contains(at, tip)))) return yield* refuse(`your copy does not have ${what} (${short(tip)}): start from \`cirak workspace\``);
      if (first) {
        yield* gitOr(() => fetchBase(at, base));
        if (!(yield* gitOr(() => hasFetchedMain(at, base)))) return yield* refuse(mergeFirst(base));
      }
      const head = yield* gitOr(() => headOf(at));
      yield* ownTestsOn(t, at, lane, head);
      // Nothing new on top: what the task asks is already built.
      if (head === tip || (first && !(yield* gitOr(() => addsWork(at, tip, base))))) {
        if (head !== tip) yield* saveFrom(onBranch(t, kept.events), at, null);
        const says = report.summary || `nothing is committed on top of ${what}`;
        // The first task: nothing was built at all, so the lane asks the owner whether to go on (tea's no_change).
        if (lane.task === 0) return (yield* move(t, kept, { _tag: "BuiltNothing", says })).lane;
        // Tea asks for every build. An earlier task can build a later one, so this one goes on (issue #171).
        return yield* keepBuilt({ ...report, notes: [`Task ${lane.task + 1}'s builder changed nothing: ${says}`, ...report.notes] });
      }
      touched = yield* touchedIn(at, tip, lane.brief, kept.events);
    }
    yield* saveFrom(onBranch(t, kept.events), at, null);
    return yield* keepBuilt(report, touched);
  });

/**
 * The fixer is done: code saves its copy on the lane (and pushes it, once the PR is open) and keeps Fixed. Refused if the
 * copy is behind the lane, or when it would push and someone else has the issue: the fix then stays in the copy, and
 * the agent is told to stop.
 */
export const fixed = (t: Target, at: string, report: Report) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const kept = yield* store.read(t.repo, t.issue, rulesOf(t.config));
    const lane = kept.lane;
    if (lane._tag !== "Fix") return yield* refuse(`the lane is at ${lane._tag}, not Fix`);
    const dirty = yield* gitOr(() => uncommitted(at));
    if (dirty.length > 0) return yield* refuse(`commit your changes first:\n${dirty.join("\n")}`);
    const tip = yield* gitOr(() => tipOf(t.root, homeOf(onBranch(t, kept.events), lane.pr)));
    const head = yield* gitOr(() => headOf(at));
    // After the owner cut the scope, or code put the test writer's files back, what is left may already be done.
    const mayBeDone = lane.cut === true || lane.problem.from === "owner";
    if (head === tip && !mayBeDone) return yield* refuse("nothing new is committed on top of the lane");
    if (!(yield* gitOr(() => contains(at, tip))))
      return yield* refuse(
        `your copy does not have the lane's head ${short(tip)}: run \`git rebase ${laneRef(t.issue)}\`, then again`,
      );
    const { base } = onBranch(t, kept.events);
    if (lane.problem.from === "main" && !(yield* gitOr(() => hasFetchedMain(at, base))))
      return yield* refuse(mergeFirst(base));
    const touched = yield* touchedIn(at, tip, lane.brief, kept.events);
    yield* saveFrom(onBranch(t, kept.events), at, lane.pr);
    return (yield* move(t, kept, { _tag: "Fixed", summary: report.summary, ...said(report), ...touched })).lane;
  });

/**
 * The event index of the review a rating should bind to: for a carried ReviewPassed, walk each `carried` SHA back to
 * the non-carried original, matching advice and judged so two reviews that shared a commit stay distinct. A match must
 * record a base, since `carryOf` carries no review without one; its value is not compared, because a carry has the new
 * main's. Null when the origin cannot be found — never the copy itself. Pure.
 */
const ratingAt = (events: ReadonlyArray<Event>, from: number): number | null => {
  let at = from;
  const seen = new Set<number>();
  while (!seen.has(at)) {
    seen.add(at);
    const review = events[at];
    if (review?._tag !== "ReviewPassed" || review.carried === undefined) return at;
    const carried = review.carried;
    const advice = JSON.stringify(review.advice ?? []);
    const judged = JSON.stringify(review.judged ?? []);
    const prev = events.findLastIndex(
      (e, i) =>
        i < at &&
        e._tag === "ReviewPassed" &&
        e.sha === carried &&
        e.base !== undefined &&
        JSON.stringify(e.advice ?? []) === advice &&
        JSON.stringify(e.judged ?? []) === judged,
    );
    if (prev < 0) return null;
    at = prev;
  }
  return null;
};

/**
 * The review `rate` takes ratings for: its event index, and its points in the order its comment numbers them. It is the
 * last review with points, or its original when it was carried. `refused`: why there is none. Pure.
 */
const reviewToRate = (issue: number, events: ReadonlyArray<Event>): { readonly at: number; readonly points: ReadonlyArray<string> } | { readonly refused: string } => {
  const last = events.findLastIndex((e) => e._tag === "ReviewFailed" || (e._tag === "ReviewPassed" && (e.advice?.length ?? 0) > 0));
  if (last < 0) return { refused: `issue #${issue} has no review finding to rate` };
  const at = ratingAt(events, last);
  if (at === null) return { refused: "the carried review's original is not on this lane; cannot rate a copy" };
  const review = events[at]!;
  const points = review._tag === "ReviewFailed" ? [...review.findings, ...(review.advice ?? [])] : review._tag === "ReviewPassed" ? (review.advice ?? []) : [];
  return { at, points };
};

/** `next`'s `rate`: how the owner can rate the last review's points, with only the numbers `rate` accepts. Empty when it accepts none. Pure. */
const rateHint = (issue: number, events: ReadonlyArray<Event>): { readonly rate?: string } => {
  const review = reviewToRate(issue, events);
  if ("refused" in review) return {};
  const numbers = review.points.flatMap((point, i) => (ruleOf(point) === null ? [] : [i + 1]));
  const [first] = numbers;
  if (first === undefined) return {};
  return {
    rate: `You can rate review point${numbers.length > 1 ? "s" : ""} ${numbers.join(", ")}: say "${first} is noise" or "${first} is right". The numbers are those in the last review comment with points.`,
  };
};

/**
 * The owner's rating of finding `finding` (from 1) of the lane's last review: "fix" or "noise". A done-when row that was
 * not met is not a rule's finding, and is not rated. A carried review keeps the original event's rating identity, so a
 * corrected rating replaces the prior one for that point after any number of carries. An unresolved origin is refused.
 */
export const rate = (t: Target, finding: number, as: RatingWord) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const kept = yield* store.read(t.repo, t.issue, rulesOf(t.config));
    const review = reviewToRate(t.issue, kept.events);
    if ("refused" in review) return yield* refuse(review.refused);
    const { at, points } = review;
    const text = points[finding - 1];
    if (text === undefined) return yield* refuse(`the last review has ${points.length} findings, not ${finding}`);
    const rule = ruleOf(text);
    if (rule === null) return yield* refuse(`finding ${finding} is not under a rubric check (a done-when line, a deviation, a repo rule or a decision): it is not rated`);
    yield* store.rate(t.repo, { issue: t.issue, at: (kept.before ?? 0) + at + 1, finding, rule, as });
    const tally = (yield* talliesHere(t)).get(rule) ?? NONE;
    return { rule, ...tally, mode: modeOf(tally) };
  });

/** Each rubric check's count in this repo: its findings on every lane here, and the owner's ratings (ratings.ts). */
const talliesHere = (t: Target) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const here = `${t.repo.owner}/${t.repo.name}`;
    const lanes = (yield* store.lanes()).filter((l) => l.repo === here);
    const found: Array<Found> = [];
    const merged = new Set<string>();
    for (const l of lanes) {
      const events = yield* store.history(t.repo, l.issue);
      found.push(...foundOf(l.issue, events));
      if (mergedOf(events)) merged.add(String(l.issue));
    }
    return talliesOf(found, yield* store.ratings(t.repo), merged);
  });

/** Every rubric check the repo's reviews use, by kind of file, with the owner's ratings and whether it blocks. */
export const rubricRules = (t: Target, read: (file: string) => string | null) =>
  Effect.gen(function* () {
    const tallies = yield* talliesHere(t);
    return KINDS.map((kind) => {
      const rubric = rubricFor(kind, read);
      return {
        kind,
        rubric: rubric.own ?? "çırak's default",
        rules: rubric.ids.map((rule) => {
          const tally = tallies.get(rule) ?? NONE;
          return { rule, ...tally, mode: modeOf(tally) };
        }),
      };
    });
  });

/** What "approve" means where the lane waits: the plan, the tests, the mutants, a changed test, a decision, or the merge. */
const approveAt = (lane: Lane): Event => {
  switch (lane._tag) {
    case "AwaitShipOk":
      return { _tag: "ShipApproved" };
    case "AwaitDecision":
      return { _tag: "DecisionKept" };
    case "AwaitExamOk":
      return { _tag: "ExamApproved" };
    case "AwaitTestsOk":
      return { _tag: "TestsOk" };
    case "AwaitMutantsOk":
      return { _tag: "MutantsLive" };
    case "AwaitTouchedOk":
      return { _tag: "TouchedOk" };
    case "Parked":
      if (lane.stop?.mergeable) return { _tag: "TakenAsIs" };
      return lane.from._tag === "AnswerMutants" ? { _tag: "MutantsLive" } : lane.goOn === true ? { _tag: "WentOn" } : { _tag: "Resumed" };
    default:
      return { _tag: "PlanApproved" };
  }
};

/** What "changes" means where the lane waits. */
const changesAt = (lane: Lane, note: string): Event => {
  switch (lane._tag) {
    case "AwaitDecision":
      return { _tag: "DecisionChanged", note };
    case "AwaitExamOk":
      return { _tag: "ExamRedo", note, owner: true };
    case "AwaitTestsOk":
      return { _tag: "TestsRedo", note };
    case "AwaitMutantsOk":
      return { _tag: "MutantsRedo", note };
    case "AwaitTouchedOk":
      return { _tag: "TouchedRedo", note };
    default:
      return { _tag: "PlanChangesAsked", note };
  }
};

/** Closes the rule changes' PR after an answer that leaves nothing in it to merge. A refusal never undoes the answer. */
const closeRulesPr = (t: Target, pr: number) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    if (forge.closePr)
      yield* forge.closePr(t.repo, pr).pipe(Effect.catch((e) => Effect.logWarning(`kept the owner's answer, but could not close PR #${pr}: ${e.why}`)));
  });

/** Takes the user's own assignment off an issue that stays open, so someone else can start on it. A refusal never undoes the close. */
const letIssueGo = (t: Target) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    if (!forge.unassign) return;
    yield* forge.unassign(t.repo, t.issue, [yield* forge.login()]);
  }).pipe(Effect.catch((e) => Effect.logWarning(`closed the lane, but could not remove your assignment from the issue: ${e.why}`)));

/**
 * What a person says. `approve` and `changes` answer whatever the lane waits on. Once someone else has the issue every
 * answer is refused, except a close, which then writes nothing to GitHub. Both are refused when GitHub does not say who
 * has it.
 */
export const say = (
  t: Target,
  words:
    | "approve"
    | "resume"
    | "recheck"
    /** Approve the plan, with the owner's own call on its size. */
    | { readonly approve: "small" | "full" }
    /** `drop`: listed paths while the rule changes' PR waits on the owner; done-when ids at a stop. */
    | { readonly cut: string; readonly drop: ReadonlyArray<string> }
    /** `replan`: back to planning, from the rule changes' PR. */
    | { readonly changes: string; readonly replan?: true }
    | { readonly answer: string }
    | { readonly close: string; readonly keepIssue: boolean },
) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const kept = yield* store.read(t.repo, t.issue, rulesOf(t.config));
    // Closing is not an answer to what the lane waits on: the owner may close it at any step before the end.
    if (typeof words === "object" && "close" in words) {
      if (kept.lane._tag === "Done" || kept.lane._tag === "Closed") return yield* refuse(`the lane has already ended (${kept.lane._tag})`);
      const { taken } = yield* mustRead(t, `close the lane on issue #${t.issue}`);
      // The issue is someone else's now: the lane ends on this machine only, and can start again if the issue comes back.
      if (taken) return (yield* keep(t, kept, { _tag: "ClosedByOwner", why: words.close, keepIssue: true })).lane;
      const closed = (yield* move(t, kept, { _tag: "ClosedByOwner", why: words.close, keepIssue: words.keepIssue })).lane;
      if (words.keepIssue) yield* letIssueGo(t);
      else {
        const forge = yield* Forge;
        yield* forge
          .closeIssue(t.repo, t.issue, "not_planned")
          .pipe(Effect.catch((e) => Effect.logWarning(`closed the lane, but could not close the issue: ${e.why}`)));
      }
      return closed;
    }
    yield* stillOurs(t);
    // Fixing is over: neither a resume nor a yes the checks do not back moves the lane.
    const stop = kept.lane._tag === "Parked" ? kept.lane.stop : undefined;
    if (stop && (words === "resume" || (words === "approve" && !stop.mergeable)))
      return yield* refuse(
        `fixing is over on this lane, so ${words} does not go on. Choose one: ${choicesOf(stop, baseFor(t.issue, baseOf(kept.events))).map((c) => `${c.name} (cirak ${c.say})`).join("; ")}. Only if the fault was outside the work: cirak resume --recheck.`,
      );
    if (typeof words === "object" && "cut" in words && kept.lane._tag === "AwaitExamOk") {
      const { pr, changes } = kept.lane;
      const problem = words.cut.trim() ? examCutProblem(changes, words.drop) : "say in the note why to drop them";
      if (problem !== null) return yield* refuse(problem);
      const [first, ...rest] = words.drop;
      const { lane } = yield* move(t, kept, { _tag: "ExamCut", note: words.cut, drop: [first!, ...rest] });
      if (lane._tag !== "Exam") yield* closeRulesPr(t, pr);
      return lane;
    }
    if (typeof words === "object" && "changes" in words && words.replan) {
      if (kept.lane._tag !== "AwaitExamOk")
        return yield* refuse(`the lane is at ${kept.lane._tag}; --replan is only for when the rule changes' PR waits on the owner`);
      const { lane } = yield* move(t, kept, { _tag: "PlanChangesAsked", note: words.changes });
      yield* closeRulesPr(t, kept.lane.pr);
      return lane;
    }
    if (typeof words === "object" && "cut" in words) {
      if (kept.lane._tag !== "Parked")
        return yield* refuse(`the lane is at ${kept.lane._tag}; the scope is cut only at a stop, and rule changes are dropped only while their PR waits on the owner`);
      const problem = words.cut.trim() ? cutProblem(kept.lane, words.drop) : "say in the note what to leave out";
      if (problem !== null) return yield* refuse(problem);
      return (yield* move(t, kept, { _tag: "ScopeCut", note: words.cut, ...(words.drop.length ? { drop: words.drop } : {}) })).lane;
    }
    if (typeof words === "object" && "approve" in words) {
      if (kept.lane._tag !== "AwaitPlanOk") return yield* refuse(`the lane is at ${kept.lane._tag}; the size is set only with the yes to a plan`);
      const problems = words.approve === "small" ? smallProblems(kept.lane) : [];
      if (problems.length) return yield* refuse(`this plan cannot be small. ${problems.join(" ")}`);
      return (yield* move(t, kept, { _tag: "PlanApproved", size: words.approve })).lane;
    }
    const event: Event =
      words === "resume"
        ? { _tag: "Resumed" }
        : words === "recheck"
          ? { _tag: "Resumed", recheck: true }
          : words === "approve"
            ? approveAt(kept.lane)
            : "answer" in words
              ? { _tag: "Answered", answer: words.answer }
              : changesAt(kept.lane, words.changes);
    const allowed: ReadonlyArray<string> | undefined = (personEvents as Record<string, ReadonlyArray<string>>)[
      kept.lane._tag
    ];
    if (!allowed?.includes(event._tag))
      return yield* refuse(`the lane is at ${kept.lane._tag}; nothing waits on a person there`);
    // Both count a parked build as done with no builder run, so its task's own test must be on the lane.
    const asBuilt = event._tag === "WentOn" || (event._tag === "Resumed" && event.recheck === true);
    if (asBuilt && kept.lane._tag === "Parked" && kept.lane.from._tag === "Build") {
      const sha = yield* gitOr(() => tipOf(t.root, homeOf(onBranch(t, kept.events), null)));
      yield* ownTestsOn(t, t.root, kept.lane.from, sha);
    }
    return (yield* move(t, kept, event)).lane;
  });

export const status = (t: Target) =>
  Effect.gen(function* () {
    const store = yield* Store;
    return yield* store.read(t.repo, t.issue, rulesOf(t.config));
  });

/** Every lane on the ledger, summed up: outcomes, minutes worked and waited, spend by step, fix rounds, stalls, findings by rule, runs off their model. */
export const report = (config: Config) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const lanes = yield* store.lanes();
    const facts = yield* Effect.forEach(lanes, (l) =>
      Effect.gen(function* () {
        const [owner = "", name = ""] = l.repo.split("/");
        const repo = { owner, name };
        const events = yield* store.history(repo, l.issue);
        // An old lane that no longer replays is still listed, read from its events alone.
        const trail = yield* store.trail(repo, l.issue, rulesOf(config)).pipe(Effect.catchTag("StoreError", () => Effect.succeed(null)));
        return { ...l, events, trail, at: yield* store.times(repo, l.issue), spends: yield* store.spent(repo, l.issue) };
      }),
    );
    const repos = [...new Set(lanes.map((l) => l.repo))];
    const ratings = new Map(
      yield* Effect.forEach(repos, (r) => {
        const [owner = "", name = ""] = r.split("/");
        return store.ratings({ owner, name }).pipe(Effect.map((got) => [r, got] as const));
      }),
    );
    const a = config.agents;
    return overviewOf(facts, ratings, {
      Triage: a.triage.model,
      Plan: a.plan.model,
      Review: a.review.model,
      Tests: a.tests.model,
      Build: a.build.model,
      Fix: a.fix.model,
    });
  });

/** What the lane's lean runs spent: each run, and the total in dollars. */
export const cost = (t: Target) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const runs = yield* store.spent(t.repo, t.issue);
    const usd = runs.reduce((sum, run) => sum + (run.usd ?? 0), 0);
    return { runs, usd: Math.round(usd * 10000) / 10000 };
  });
