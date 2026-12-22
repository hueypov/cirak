/**
 * What the commands do with a lane: move it by one event and tell GitHub, run the code steps, and say what is next.
 * `next` runs every code step (checks, merge) itself and stops only where an agent or a person must act.
 */
import { createHash, randomUUID } from "node:crypto";
import { Effect, Fiber } from "effect";
import { CODE_TTL, claimOf, holds, lostWhy, WAIT_TTL } from "./lock.ts";
import { once } from "./writes.ts";
import { type AgentLane, briefOf, followUpOf } from "./briefs.ts";
import { checkAt, testsAt, testsIn, withCopy } from "./check.ts";
import { silentTestChanges } from "./tests.ts";
import { mutantsForm, mutantsPrompt, mutateIn, readAnswered, spansOf } from "./mutation.ts";
import { mutantText, placeIn } from "./mutant.ts";
import { diagnosticOf, fileProblems, findingProperties, includedBy, loadBroke, readRun, readWritten, resultsOf, saidOf, SURPRISE_WORDS, writerForm, writerPrompt } from "./testwriter.ts";
import { overviewOf } from "./overview.ts";
import { addedLines } from "./exam.ts";
import { checkHead, localAt } from "./local-checks.ts";
import { type Ci, ciOf, githubVerdict, joinedVerdict, redText } from "./ci.ts";
import { approvalOf, CODEOWNERS_FILES, ownerRulesOf } from "./codeowners.ts";
import { examCriteria, examForm, examPrompt, examReasons, isRuleOf, readExam } from "./exam.ts";
import { criteriaOf, listOf } from "./criteria.ts";
import { readyRules, readyToMerge } from "./ready.ts";
import { Lean, type LeanAsk, type LeanError, READ_TOOLS } from "./lean.ts";
import { childSpends } from "./logs.ts";
import {
  aheadOfBase,
  catchUp,
  changedFiles,
  changedBetween,
  changedSince,
  commitFiles,
  committed,
  diffOf,
  filesAt,
  textAt,
  contains,
  includesFix,
  hasFetchedMain,
  headOf,
  inProject,
  type LaneHome,
  laneRef,
  fetchBase,
  onBase,
  prHasMain,
  baseTip,
  replays,
  testedOn,
  pinDraft,
  saveDraft,
  publishLane,
  pushTo,
  saveLane,
  savedLocally,
  deliverLocal,
  sweep,
  tipOf,
  uncommitted,
  workspace,
} from "./local.ts";
import { deviationsText, prBodyOf, type Report } from "./report.ts";
import { eventOfPlan, eventOfTriage, MAX_OTHERS, packIntake, planForm, planPrompt, triageForm, triagePrompt } from "./intake.ts";
import { briefOf as reviewBriefOf, decisionsOf, gateReview, packReview, readSheet, reviewForm, reviewPrompt, ruleOf, type Ticket, verdictOf } from "./review.ts";
import { foundOf, type Found, mergedOf, modeOf, noiseOf, NONE, type RatingWord, talliesOf } from "./ratings.ts";
import { KINDS, rubricFor } from "./rubric.ts";
import { type AgentStep, type Config, rulesOf, type Target as T3Target, targetOf } from "./config.ts";
import { Forge, ForgeError, type IssueInfo, type Repo } from "./forge.ts";
import { agentEvents, buildsOf, type Event, judgedIds, type Lane, moverOf, personEvents, type Step } from "./lane.ts";
import { type Kept, Store, StoreError } from "./store.ts";

export type Target = {
  readonly repo: Repo;
  readonly issue: number;
  /** The project's own folder, where the chat runs. */
  readonly root: string;
  readonly config: Config;
};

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
    case "Parked":
      return `${LABEL_PREFIX}needs-you`;
    default:
      return `${LABEL_PREFIX}${lane._tag.toLowerCase()}`;
  }
};

const short = (sha: string) => sha.slice(0, 7);
const numbered = (lines: ReadonlyArray<string>, from = 0) => lines.map((line, i) => `${from + i + 1}. ${line}`).join("\n");
/** The rating invite for a numbered list: it names only the numbers `rate` accepts (bracketed rubric checks), or is empty. */
const rateInvite = (lines: ReadonlyArray<string>, from = 0): string => {
  const rateable = lines.flatMap((line, i) => (ruleOf(line) !== null ? [from + i + 1] : []));
  if (rateable.length === 0) return "";
  if (rateable.length === lines.length) return ' (rate one with "<number> is noise" or "<number> is right")';
  const n = rateable[0]!;
  return ` (rate ${rateable.join(", ")} with "${n} is noise" or "${n} is right")`;
};
/** Advice list with its own rating invite. */
const adviceBlock = (advice: ReadonlyArray<string>, from = 0): string => `\n\nAdvice, not blocking${rateInvite(advice, from)}:\n${numbered(advice, from)}`;

/** Opening of a review-made ExamRedo note: findings follow as top-level `- ` lines. */
const REVIEW_EXAM_REDO = "a review of the rule changes found:\n";

/** The brief a lane carries, including under fixing / from / the reviewed loop. */
const briefOn = (lane: Lane): { readonly criteria: ReadonlyArray<{ readonly id: string; readonly text: string }> } | null => {
  if ("brief" in lane) return lane.brief;
  if (lane._tag === "TestFindings") return lane.fixing.brief;
  if (lane._tag === "AwaitDecision") return lane.review.brief;
  if (lane._tag === "Parked") return briefOn(lane.from);
  return null;
};

/** The PR on this lane (or under fixing / from / then), or null when the work still has none. */
const prOn = (lane: Lane): number | null => {
  if ("pr" in lane && lane.pr !== null && lane.pr !== undefined) return lane.pr;
  if (lane._tag === "Exam" && lane.redo !== null) return lane.redo.pr;
  if (lane._tag === "TestFindings") return lane.fixing.pr;
  if (lane._tag === "AwaitDecision" && "pr" in lane.review) return lane.review.pr ?? null;
  if (lane._tag === "Parked") return prOn(lane.from);
  return null;
};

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

/** What a review's comment ends with: what it questions of the owner's decisions, and what it did not look at. */
const reviewTail = (event: { readonly disputes?: ReadonlyArray<string>; readonly skipped?: ReadonlyArray<string>; readonly gaps?: ReadonlyArray<string> }) =>
  `${event.disputes?.length ? `\n\nThe review questions a decision you made. Say in your chat which stands:\n${event.disputes.map((d) => `- ${d}`).join("\n")}` : ""}${event.skipped?.length ? `\n\nNot looked at:\n${event.skipped.map((s) => `- ${s}`).join("\n")}` : ""}${event.gaps?.length ? `\n\nLeft unclear to the reviewer:\n${event.gaps.map((g) => `- ${g}`).join("\n")}` : ""}`;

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

/** The one comment each event leaves on the issue, so its history stays there. */
export const commentOf = (event: Event, lane: Lane): string => {
  const line = (() => {
    switch (event._tag) {
      case "IssueChanged": {
        const fields = event.changed === "both" ? "title and body" : event.changed;
        const next = lane._tag === "Parked" ? lane.reason : `Starting retry ${event.retry}.`;
        return `Discarded ${event.step} because the issue ${fields} changed. ${next}`;
      }
      case "Triaged":
        return `Triaged. Done when:\n${listOf(criteriaOf(event.doneWhen))}`;
      case "NotActionable":
        return `Not building this: ${event.reason}`;
      case "Asked":
        return `A question before this can be planned:\n\n> ${event.question.replace(/\n/g, "\n> ")}${event.options?.length ? `\n\nOptions:\n${event.options.map((o) => `- ${o}`).join("\n")}` : ""}\n\nAnswer it in your chat.`;
      case "Answered":
        return `The owner answered:\n\n> ${event.answer.replace(/\n/g, "\n> ")}\n\nTriaging again.`;
      case "Planned":
        return `Plan ready. Say **ok** in your chat (or \`cirak approve\`) to build it.\n\n${event.plan}`;
      case "PlanApproved":
        return lane._tag === "Tests" ? "Plan approved. Writing a test for each property first." : "Plan approved. Building.";
      case "ExamLanded":
        return `Rule changes written and opened as #${event.pr}:\n${event.files.map((f) => `- ${f}`).join("\n")}\n\nThey merge first, before any test or code. Checking and reviewing them before you read them.`;
      case "ExamReviewed":
        return `The checks and a review passed on the rule changes at ${short(event.sha)}.${event.advice?.length ? `\n\nAdvice, not blocking:\n${numbered(event.advice)}` : ""}\n\nRead #${lane._tag === "AwaitExamOk" ? lane.pr : "?"}, then say **ok** in your chat, or ask for **changes**.`;
      case "ExamApproved":
        return "Rule changes approved. Checking and merging them.";
      case "ExamRedo":
        return `Rule changes sent back to their writer: ${event.note}${event.advice?.length ? `\n\nAdvice, not blocking:\n${numbered(event.advice, event.findings?.length ?? 0)}` : ""}`;
      case "ExamCaughtUp":
        return `Took main into the rule changes at ${short(event.sha)}; the files you said yes to are unchanged.`;
      case "ExamMerged":
        return `Rule changes merged as ${short(event.sha)}. ${lane._tag === "Tests" ? "Writing a test for each property first." : "Building."}`;
      case "TestsWritten":
        if (lane._tag === "Fix" || (lane._tag === "AwaitTestsOk" && lane.fixing !== null))
          return `Tests for the review's findings, at ${short(event.sha)} on the lane:\n${event.files.map((f) => `- ${f}`).join("\n") || "- (none)"}\n\nRun there:\n${event.checked.map((c) => `- ${c.property}: ${c.result}`).join("\n") || "- (no test)"}${
            event.found
              ? `\n\nThese did not do as their finding says:\n${event.found.map((f) => `- ${f.property}: ${SURPRISE_WORDS[f.for]}${f.why ? ` (${f.why})` : ""}`).join("\n")}\n\nSay **ok** in your chat to fix on these tests anyway, or ask for **changes** with what the writer should do.`
              : "\n\nEach fails, as its finding says. Fixing."
          }`;
        return `Tests written first, at ${short(event.sha)} on the default branch:\n${event.files.map((f) => `- ${f}`).join("\n") || "- (none)"}\n\nRun there:\n${event.checked.map((c) => `- ${c.property}: ${c.result}`).join("\n") || "- (no test)"}${
          event.found
            ? `\n\nThese did not do as their property says:\n${event.found.map((f) => `- ${f.property}: ${SURPRISE_WORDS[f.for]}${f.why ? ` (${f.why})` : ""}`).join("\n")}\n\nSay **ok** in your chat to build on these tests anyway, or ask for **changes** with what the writer should do.`
            : "\n\nEach did as its property says. Building."
        }`;
      case "TestsOk":
        return `The owner takes the tests as they are. ${lane._tag === "Fix" ? "Fixing." : "Building."}`;
      case "TestsRedo":
        return `Tests sent back to the writer: ${event.note}`;
      case "TestsBroke":
        return lane._tag === "Parked"
          ? `The writer's tests did not run again (crashed or failed to load), so the lane parked. Resume gives the writer one more try.\n\n${event.output}`
          : `The writer's tests did not run (crashed or failed to load); back to the writer:\n\n${event.output}`;
      case "Mutated":
        return `Mutation at ${short(event.sha)}: ${event.found} mutants on the added lines, ${event.ran} run, ${event.killed} killed, ${event.compileErrors} rejected by the typecheck.${event.known ? ` ${event.known} lived that were already answered.` : ""}${
          event.survived.length ? `\n\n${event.survived.length} lived, so a bug like them would pass too. The test writer answers each:\n${event.survived.map((m) => `- ${mutantText(m)}`).join("\n")}` : ""
        }`;
      case "MutantsAnswered":
        return `The test writer answered the mutants.${event.killed.length ? `\n\nKilled by new tests (${event.files.join(", ")}), each seen red with its mutant in and green without:\n${event.killed.map((m) => `- ${m}`).join("\n")}` : ""}${
          event.noise.length ? `\n\nNoise, left to live (a test would only lock a detail):\n${event.noise.map((m) => `- ${m.mutant}: ${m.why}`).join("\n")}` : ""
        }${event.cannot.length ? `\n\nNo test can tell these apart, the writer says. Say **ok** in your chat to let them live, or ask for **changes** with why a test can:\n${event.cannot.map((m) => `- ${m.mutant}: ${m.why}`).join("\n")}` : ""}`;
      case "MutantsMissed":
        return `The writer's tests did not kill these (or failed on the code as it is); back to the writer:\n${event.mutants.map((m) => `- ${m}`).join("\n")}`;
      case "MutantsLive":
        return "The owner lets those mutants live.";
      case "MutantsRedo":
        return `The owner wants tests for those mutants: ${event.note}`;
      case "PlanChangesAsked":
        return `Plan changes asked: ${event.note}`;
      case "TaskBuilt":
        return `Task ${"task" in lane && lane.task !== null ? lane.task + 1 : "?"} built and saved on the lane. Checking and reviewing it before the next task.${leftPlan(event)}`;
      case "Built":
        return `${event.pr ? `Built: #${event.pr}.` : "Built. Checking and reviewing it on this machine; the PR opens once both pass."}${leftPlan(event)}`;
      case "Published":
        return `Checks and review passed: opened #${event.pr}.`;
      case "CaughtUp":
        return `Merged the default branch into the work (no conflicts) at ${short(event.sha)}. Checking again.`;
      case "MainConflicts":
        return `The default branch moved and conflicts with the work in:\n${event.files.map((f) => `- ${f}`).join("\n")}`;
      case "MainMoved":
        return "GitHub would not merge: the default branch moved. Catching up and checking again.";
      case "ChecksPassed":
        return `Checks passed at ${short(event.sha)}.`;
      case "CiFailed":
        return `GitHub's CI failed at ${short(event.sha)}.\n\n<details><summary>output</summary>\n\n\`\`\`\n${event.output}\n\`\`\`\n</details>`;
      case "ChecksFailed":
        return `Checks failed at ${short(event.sha)}.\n\n<details><summary>output</summary>\n\n\`\`\`\n${event.output}\n\`\`\`\n</details>`;
      case "ReviewPassed":
        if (event.carried) return `Review carried from ${short(event.carried)} to ${short(event.sha)}: only main moved under it, and the reviewed diff replays to exactly this head.`;
        return `Review passed at ${short(event.sha)}.${gradesOf(event, lane)}${event.advice?.length ? adviceBlock(event.advice) : ""}${reviewTail(event)}`;
      case "ReviewFailed":
        return `Review failed at ${short(event.sha)}${rateInvite([...event.findings, ...(event.advice ?? [])])}:\n${numbered(event.findings)}${gradesOf(event, lane)}${event.advice?.length ? `\n\nAdvice, not blocking:\n${numbered(event.advice, event.findings.length)}` : ""}${event.found?.length ? `\n\nNew done-when lines from findings no line covered:\n${event.found.map((f) => `- ${f}`).join("\n")}` : ""}${reviewTail(event)}`;
      case "DecisionKept":
        return "The owner keeps their decision. Going on with the review's outcome.";
      case "DecisionChanged":
        return `The owner changed a decision the review questioned: ${event.note}`;
      case "FixDiverged":
        return `The PR moved to ${short(event.head)}. Retrying this fix from the new branch head with the previous fix at ${event.sha}.`;
      case "Fixed":
        return `Fix saved. Checking again.${event.summary ? `\n\n${event.summary}` : ""}${leftPlan(event)}`;
      case "HeadMoved":
        return `The work moved to ${short(event.sha)}. Checking again.`;
      case "MergeAsked":
        return `This merges only after the owner says yes in their chat, because:\n${event.reasons.map((r) => `- ${r}`).join("\n")}`;
      case "ShipApproved":
        return "Merge approved.";
      case "Merged":
        return `Merged as ${short(event.sha)}.`;
      case "Stuck":
        return `Stopped: ${event.reason}`;
      case "BuiltNothing":
        return `The builder changed nothing this round: ${event.says}\n\nShould the lane go on with the work as it is? The checks still run before anything lands.`;
      case "WentOn":
        return "The owner says go on with the work as it is. Checking it next.";
      case "Resumed":
        return "Resumed.";
      case "ClosedByOwner":
        return `Closed by the owner: ${event.why}\n\nThis lane does no more work. Its branch and any PR it opened are left as they are.${
          event.keepIssue ? " The issue stays open, so a new lane can start on it." : " The issue is closed as not planned; reopen it to start again."
        }`;
    }
  })();
  const parked = lane._tag === "Parked" ? "\n\nNeeds you: say **resume** in your chat when it can go on." : "";
  const round = "round" in lane && lane.round > 0 ? ` (fix round ${lane.round})` : "";
  // Reviews on a PR: round on its own last line so numbered findings/advice stay whole. No-PR reviews and
  // every other event keep the old suffix on the body's last line (c3 / c14).
  const reviewBody =
    (event._tag === "ReviewPassed" && !event.carried) || event._tag === "ReviewFailed" || event._tag === "ExamReviewed";
  const end = round === "" ? "" : reviewBody && prOn(lane) !== null && line.includes("\n") ? `\n${round}` : round;
  return `**çırak** · ${line}${parked}${end}`;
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

/** The one short line the issue gets in place of a review comment posted on `pr` at `url`. */
export const issueLineOf = (event: Event, lane: Lane, pr: number, url: string): string => {
  const on = `on [#${pr}](${url})`;
  const line = (() => {
    switch (event._tag) {
      case "ReviewPassed":
        return `Review passed at ${short(event.sha)}${event.advice?.length ? `: ${event.advice.length} advice` : ""}, ${on}.`;
      case "ReviewFailed":
        return `Review failed at ${short(event.sha)}: ${event.findings.length} findings, ${on}.`;
      case "ExamReviewed":
        return `The checks and a review passed on the rule changes at ${short(event.sha)}${event.advice?.length ? `: ${event.advice.length} advice` : ""}, ${on}. Say **ok** in your chat, or ask for **changes**.`;
      case "ExamRedo":
        // Count only from stored findings; never invent a number from note Markdown.
        return `Rule changes sent back to their writer: ${event.findings!.length} findings${event.advice?.length ? `, ${event.advice.length} advice` : ""}, ${on}.`;
      default:
        return `${event._tag}, ${on}.`;
    }
  })();
  // The full comment, with the questioned decision, is on the PR; the issue still says the lane waits on the owner.
  const parked =
    lane._tag === "Parked"
      ? "\n\nNeeds you: say **resume** in your chat when it can go on."
      : lane._tag === "AwaitDecision"
        ? `\n\nNeeds you: the review questions a decision you made (details ${on}). Say in your chat which stands.`
        : "";
  const round = "round" in lane && lane.round > 0 ? ` (fix round ${lane.round})` : "";
  const end = round === "" ? "" : parked !== "" ? `\n${round}` : round;
  return `**çırak** · ${line}${parked}${end}`;
};

/**
 * Keeps one event, then leaves its comment and label. GitHub failing to take those never undoes the event.
 * If the PR comment fails, the full review text falls back onto the issue. One move awaits its own PR then
 * issue posts in order; concurrent moves share no queue, so cross-move issue order is best-effort.
 */
export const move = (t: Target, kept: Kept, event: Event): Effect.Effect<Kept, StoreError | ForgeError, Store | Forge> =>
  Effect.gen(function* () {
    const store = yield* Store;
    const next = yield* store.append(t.repo, t.issue, kept, event, rulesOf(t.config));
    return yield* afterMove(t, kept, event, next);
  });

const afterMove = (t: Target, kept: Kept, event: Event, next: Kept) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    if ((event._tag === "Built" || event._tag === "TaskBuilt" || event._tag === "Fixed") && event.sha) {
      const stop = yield* deliverChild(t, next, Effect.void);
      if (stop) return yield* move(t, next, stop);
    }
    const full = commentOf(event, next.lane);
    // Route from the lane the review ran on, before the transition hides its PR under fixing / from / then.
    const pr = reviewPrOf(event, kept.lane);
    yield* Effect.gen(function* () {
      if (pr === null) {
        yield* forge.comment(t.repo, t.issue, full);
      } else {
        const onPr = yield* forge.comment(t.repo, pr, full).pipe(Effect.result);
        if (onPr._tag === "Failure") {
          yield* Effect.logWarning(`kept ${event._tag}, but GitHub did not take the note: ${onPr.failure.why}`);
          yield* forge.comment(t.repo, t.issue, full);
        } else {
          yield* forge.comment(t.repo, t.issue, issueLineOf(event, next.lane, pr, onPr.success.url));
        }
      }
      yield* forge.setLabel(t.repo, t.issue, labelOf(next.lane), LABEL_PREFIX);
    }).pipe(Effect.catch((e) => Effect.logWarning(`kept ${event._tag}, but GitHub did not take the note: ${e.why}`)));
    return next;
  });

/** Keeps what one lean run spent. Failing to keep it never stops the lane. */
const keepSpend = (t: Target, step: Step, model: string, session: string | null, done: Pick<LeanError, "usd" | "usage">) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const u = done.usage ?? { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
    yield* store
      .spend(t.repo, t.issue, { step, model, session, usd: done.usd, ...u })
      .pipe(Effect.catch((e) => Effect.logWarning(`could not keep the spend: ${e.why}`)));
  });

type Answer = { readonly event: Event } | { readonly refused: string };
type Read<A> = { readonly value: A } | { readonly refused: string };
type Ran<A> = { readonly value: A } | { readonly stuck: Event };

const stuck = (reason: string): Ran<never> => ({ stuck: { _tag: "Stuck", reason } });

/**
 * One lean run, read by `readOf`: its model, then its backup if the run fails. A refused form is asked again, in the
 * same session, up to `asks` times: cheap, since the session is cached. Every run's spend is kept. Answers what
 * `readOf` read, or the Stuck event that says why there is nothing.
 */
const leanRead = <A>(
  t: Target,
  step: Step,
  agent: AgentStep,
  ask: Omit<LeanAsk, "model" | "effort" | "budget" | "resume">,
  readOf: (form: unknown) => Read<A>,
  asks = 1,
) =>
  Effect.gen(function* () {
    // why: a writer can park a clash even when its empty lists would fail ordinary validation.
    const writer = ask.form === writerForm || ask.form === mutantsForm || ask.form === examForm;
    const readAnswer = (form: unknown) => {
      if (writer && typeof form === "object" && form !== null && "stuck" in form && typeof form.stuck === "string" && form.stuck.trim()) {
        return stuck(form.stuck);
      }
      return readOf(form);
    };
    const lean = yield* Lean;
    const settings = t.config.agents[agent];
    const models = [...new Set([settings.model, settings.backup])];
    const fails: Array<string> = [];
    for (const model of models) {
      const base = { ...ask, model, effort: settings.effort, budget: settings.budget, resume: null };
      const first = yield* lean.run(base).pipe(Effect.result);
      if (first._tag === "Failure") {
        yield* keepSpend(t, step, model, null, first.failure);
        if (first.failure.kind === "budget") return stuck(`the ${agent} run hit its $${settings.budget} budget. Raise [agents.${agent}] budget, then resume.`);
        fails.push(`${model}: ${first.failure.why}`);
        continue;
      }
      yield* keepSpend(t, step, model, first.success.session, first.success);
      let session = first.success.session;
      let read = readAnswer(first.success.form);
      if ("stuck" in read) return read;
      for (let n = 0; n < asks && "refused" in read; n++) {
        const again = yield* lean
          .run({ ...base, prompt: `Your form was refused: ${read.refused} Answer the form again.`, resume: session })
          .pipe(Effect.result);
        if (again._tag === "Failure") {
          yield* keepSpend(t, step, model, session, again.failure);
          return stuck(`the ${agent} form was refused (${read.refused}), and asking again failed: ${again.failure.why}`);
        }
        session = again.success.session;
        yield* keepSpend(t, step, model, session, again.success);
        read = readAnswer(again.success.form);
        if ("stuck" in read) return read;
      }
      return "value" in read ? ({ value: read.value } satisfies Ran<A>) : stuck(`the ${agent} form was refused ${asks + 1} times: ${read.refused}`);
    }
    return stuck(`the ${agent} run failed on every model. ${fails.join("; ")}`);
  });

/** One lean step whose form is the lane's event. Answers the event, or Stuck with the reason. */
const runLean = (
  t: Target,
  step: Step,
  agent: AgentStep,
  ask: Omit<LeanAsk, "model" | "effort" | "budget" | "resume">,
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

const tryOr = <A>(f: () => A) => Effect.try({ try: f, catch: (e) => (e instanceof Error ? e.message : String(e)) });

/** The review, run lean: pack, gate, one reviewer (tea runs one; a focus is only an option there), its form as the lane's event. */
const review = (t: Target, lane: Extract<Lane, { _tag: "Review" }>, issue: { title: string; body: string }, events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const noise = noiseOf(t.issue, events, yield* store.ratings(t.repo).pipe(Effect.mapError((e) => e.why)));
    const pack = yield* tryOr(() =>
      packReview(t.root, {
        issue: { number: t.issue, title: issue.title, body: issue.body },
        change: `${lane.pr === null ? `the branch ${branchOf(t)} (no PR yet)` : `PR #${lane.pr}`}${
          lane.task === null ? "" : `, task ${lane.task + 1} of ${lane.brief.tasks.length} ("${lane.brief.tasks[lane.task]!.title}"), against that task's done-when lines only`
        }`,
        head: lane.sha,
        criteria: lane.brief.criteria.filter((c) => judgedIds(lane.brief, lane.task).includes(c.id)),
        plan: lane.brief.plan,
        deviations: [...lane.brief.deviations, ...(lane.brief.notes ?? [])],
        decisions: decisionsOf(events),
        checks: t.config.checks.map((c) => c.name),
        noise,
      }),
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

/** Triage or plan, run lean at the default branch's tip. */
const intake = (t: Target, lane: Extract<Lane, { _tag: "Triage" | "Plan" }>, issue: { title: string; body: string }) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const others = lane._tag === "Triage" ? yield* forge.issues(t.repo, MAX_OTHERS).pipe(Effect.mapError((e) => e.why)) : [];
    const pack = yield* tryOr(() => packIntake(t.root, { number: t.issue, title: issue.title, body: issue.body }, others));
    const cwd = yield* tryOr(() => workspace(t.root, t.repo, t.issue, lane._tag, { _tag: "Default" }));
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
            exists: (path) => onBase(t.root, path),
            isRule: isRuleOf(t.config.exam),
          }, lane.nextCriterionId),
          PLAN_ASKS,
        );
  }).pipe(Effect.catch((why: string) => Effect.succeed({ _tag: "Stuck", reason: `could not ${lane._tag.toLowerCase()}: ${why}` } satisfies Event)));

/**
 * The last passing review, carried to `sha` when only main moved under it (tea: stages/pipeline/carry.ts, `replayed`):
 * its diff, replayed onto the main `sha` was tested on, gives exactly `sha`'s tree. Null when it must be reviewed.
 */
const carryOf = (t: Target, events: ReadonlyArray<Event>, lane: Extract<Lane, { _tag: "Review" }>): Event | null => {
  const sha = lane.sha;
  const last = events.findLast((e) => e._tag === "ReviewPassed");
  if (last?._tag !== "ReviewPassed" || last.base === undefined || last.sha === sha) return null;
  // Only a review of the same lines, at their versions now: a task's review never stands for another's, or the last one.
  const now = lane.brief.criteria.filter((c) => judgedIds(lane.brief, lane.task).includes(c.id)).map((c) => `${c.id} v${c.version}`);
  const then = (last.judged ?? []).map((j) => `${j.id} v${j.version}`);
  if (now.length !== then.length || now.some((x) => !then.includes(x))) return null;
  const base = testedOn(t.root, sha);
  if (!replays(t.root, { head: last.sha, base: last.base }, { head: sha, base })) return null;
  const { carried: _, ...rest } = last;
  return { ...rest, sha, base, carried: last.sha };
};

/** Where the lane's commits are: on this machine until its PR is opened. */
const homeOf = (t: Target, pr: number | null): LaneHome => ({ issue: t.issue, branch: branchOf(t), published: pr !== null });

/** A PR the lane has must still be open; a lane with none has nothing to ask GitHub. */
const stillOpen = (t: Target, pr: number | null) =>
  Effect.gen(function* () {
    if (pr === null) return null;
    const info = yield* (yield* Forge).pr(t.repo, pr);
    return info.state === "open" ? null : `PR #${pr} is ${info.state}`;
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
/** A repo with workflows that has no check run on the PR this long after it was pushed runs none on PRs. */
const CI_START_MS = 2 * 60_000;

/** One local run per watch. Only GitHub can make progress while we wait. */
const watchCi = (t: Target, pr: number, sha: string) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const mode = t.config.github;
    if (mode !== null) {
      const run = yield* checkHead(t.root, t.repo, pr, sha, t.config);
      if (run.statusWarning) yield* Effect.logWarning(run.statusWarning);
      if (run.why) yield* Effect.logWarning(run.why);
      const local = localAt([run], sha);
      const started = Date.now();
      for (;;) {
        const evidence = mode === "none" || !forge.githubChecks ? null :
          yield* forge.githubChecks(t.repo, pr, sha).pipe(Effect.orElseSucceed(() => null));
        const github = mode === "none" ? null : githubVerdict(evidence, mode);
        switch (joinedVerdict(local, github)) {
          case "green": return { _tag: "Green" } satisfies Ci;
          case "red": {
            const failures = run.results.filter((r) => r.state === "red").map((r) => r.name);
            if (github === "red") failures.push("GitHub checks on PR #" + pr);
            return { _tag: "Red", failed: [], output: "Failed: " + failures.join(", ") } as const;
          }
          case "stuck": return { _tag: "Stuck", reason: "Incomplete or unreadable GitHub checks on PR #" + pr } as const;
          case "pending":
            if (local === "pending" || Date.now() - started >= CI_WATCH_MS)
              return { _tag: "Pending", names: [run.why ?? "waiting for selected GitHub checks"] } satisfies Ci;
            yield* Effect.sleep(CI_POLL);
        }
      }
    }
    const workflows = yield* tryOr(() => {
      fetchBase(t.root);
      return onBase(t.root, ".github/workflows");
    }).pipe(Effect.orElseSucceed(() => true));
    if (!workflows) return { _tag: "None" } satisfies Ci;
    const started = Date.now();
    for (;;) {
      const ci = ciOf(yield* forge.checkRuns(t.repo, sha));
      const waited = Date.now() - started;
      if (ci._tag === "Red" || ci._tag === "Green") return ci;
      if (ci._tag === "None" && waited >= CI_START_MS) return ci;
      if (waited >= CI_WATCH_MS) return ci._tag === "None" ? ({ _tag: "Pending", names: [] } satisfies Ci) : ci;
      yield* Effect.sleep(CI_POLL);
    }
  });

/**
 * Why merging `sha` needs the owner's yes: changed files CODEOWNERS (on the default branch) gives to someone other than
 * çırak's own login, and changes to what judges the work. Empty when nothing does.
 */
/**
 * Whose yes the merge waits on (tea's ship gate): the files that judge the work (exam.ts), and CODEOWNERS' approval at
 * the head (codeowners.ts). `mine`: the owner already said yes in their chat. A repo with no CODEOWNERS needs none.
 */
const approvalAt = (t: Target, pr: number, sha: string, mine: boolean) =>
  Effect.gen(function* () {
    const text = yield* tryOr(() => CODEOWNERS_FILES.map((path) => committed(t.root, path)).find((found) => found !== null) ?? null);
    const files = yield* tryOr(() => changedFiles(t.root, sha));
    const exam = mine ? [] : examReasons(files, yield* tryOr(() => diffOf(t.root, sha)), t.config.exam);
    if (text === null) return { exam, approval: { _tag: "not_needed" } as const };
    const forge = yield* Forge;
    const me = yield* forge.login().pipe(Effect.mapError((e) => e.why));
    const reviews = yield* forge.reviews(t.repo, pr).pipe(Effect.mapError((e) => e.why));
    return { exam, approval: approvalOf(ownerRulesOf(text), files, me, mine, reviews, sha) };
  });

type IssueChange = Extract<Event, { _tag: "IssueChanged" }>;
const digest = (text: string) => createHash("sha256").update(text, "utf16le").digest("hex");
const fingerprint = ({ title, body }: Ticket) => ({ titleHash: digest(title), bodyHash: digest(body) });

const verifyIssue = (t: Target, kept: Kept, step: IssueChange["step"], before: ReturnType<typeof fingerprint>) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const after = fingerprint(yield* forge.issue(t.repo, t.issue));
    const title = before.titleHash !== after.titleHash;
    const body = before.bodyHash !== after.bodyHash;
    if (!title && !body) return null;
    const last = kept.events.at(-1);
    const retry = last?._tag === "IssueChanged" && last.step === step ? last.retry + 1 : 1;
    return { _tag: "IssueChanged", step, changed: title && body ? "both" : title ? "title" : "body", retry } satisfies IssueChange;
  });

// A writer can prepare an unreachable commit. Only acceptance may move a ref or publish a PR.
type Prepared = Event | { readonly accept: Effect.Effect<Event, string, Store | Forge> };
// A writer event with draftPr is also its delivery intent (null means local).
// Older events and answers without new files have no outstanding write.
const lastDraft = (kept: Kept) => kept.events.findLastIndex((event) => "draftPr" in event && event.draftPr !== undefined);

const deliverDraft = (t: Target, kept: Kept, guard: Effect.Effect<void, StoreError, Store>) =>
  Effect.gen(function* () {
    const index = lastDraft(kept);
    const event = kept.events[index];
    if (!event || !("draftPr" in event) || event.draftPr === undefined) return;
    const home = homeOf(t, event.draftPr);
    const sha = event.sha;
    const key = `draft:${index + 1}:${sha}`;
    // Check PR state after recording intent and before even fetching the branch. A closed PR may have lost it.
    const open = stillOpen(t, event.draftPr).pipe(Effect.provideService(Forge, yield* Forge));
    const beforeSave = open.pipe(
      Effect.mapError((e) => new StoreError({ why: e.why })),
      Effect.flatMap((reason) => reason === null ? guard : refuse(reason)),
    );
    const result = yield* once(t.repo, t.issue, {
      key,
      // saveDraft inspects the published head under the guard, including on recovery.
      look: tryOr(() => !home.published && savedLocally(t.root, t.issue, sha) ? sha : null),
      send: tryOr(() => saveDraft(t.root, home, sha, event.files, event._tag === "TestsBroke")),
      encode: String,
      decode: String,
    }, beforeSave).pipe(Effect.result);
    if (result._tag === "Failure") {
      const reason = yield* open;
      if (reason !== null) return { _tag: "Stuck", reason } satisfies Event;
      return yield* refuse(`could not save accepted draft ${sha}: ${result.failure}`);
    }
  });

/** What one code step left: the lane, or that it waits on GitHub and `next` must be run again. */
type CodeRan = Kept | { readonly waiting: string };

/** `guard`: refused once this operator no longer holds the lane; checked just before a write that leaves the machine. */
const runCode = (t: Target, kept: Kept, guard: Effect.Effect<void, StoreError, Store>): Effect.Effect<CodeRan, unknown, Store | Forge | Lean> =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const lane = kept.lane;
    if (lane._tag === "Check") {
      const stop = yield* deliverChild(t, kept, guard);
      if (stop) return yield* move(t, kept, stop);
      const caught = yield* tryOr(() => catchUp(t.root, homeOf(t, lane.pr), lane.delivery?.sha)).pipe(
        Effect.catch((why: string) => Effect.succeed({ _tag: "Failed", why } as const)),
      );
      switch (caught._tag) {
        case "FixDiverged":
          return yield* move(t, kept, caught);
        case "Failed":
          return yield* move(t, kept, { _tag: "Stuck", reason: `could not take the default branch into the work: ${caught.why}` });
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
      const result = checkAt(t.root, head, t.config);
      switch (result._tag) {
        case "Green":
          return yield* move(t, kept, { _tag: "ChecksPassed", sha: head });
        case "Red":
          return yield* move(t, kept, { _tag: "ChecksFailed", sha: head, output: result.output });
        case "MainRed":
          return yield* move(t, kept, {
            _tag: "Stuck",
            reason: `main is already red: ${result.name} fails on the default branch too, so the PR cannot fix it. Make it pass on main (or fix the check in .cirak.toml), then resume.\n\n${result.output}`,
          });
        case "Broken":
          return yield* move(t, kept, { _tag: "Stuck", reason: result.why });
      }
    }
    const live = (step: IssueChange["step"], prepare: (issue: IssueInfo) => Effect.Effect<Prepared, unknown, Store | Forge | Lean>) =>
      Effect.gen(function* () {
        const issue = yield* forge.issue(t.repo, t.issue);
        const before = fingerprint(issue);
        const result = yield* prepare(issue);
        const drop = yield* verifyIssue(t, kept, step, before);
        yield* guard;
        const store = yield* Store;
        const rules = rulesOf(t.config);
        // Recheck ownership and revision inside the same lock as the Git write and append.
        const { event, next, stop } = yield* store.exclusive(t.repo, t.issue, Effect.gen(function* () {
          yield* guard;
          const current = yield* store.read(t.repo, t.issue, rules);
          if (current.revision !== kept.revision) return yield* refuse("the lane changed during this step, discard its result");
          const event = drop ?? ("accept" in result
            ? yield* result.accept.pipe(Effect.catch((why) => Effect.succeed({ _tag: "Stuck", reason: `could not save ${step}: ${why}` } satisfies Event)))
            : result);
          if ("draftPr" in event && event.draftPr !== undefined)
            yield* tryOr(() => pinDraft(t.root, t.issue, event.sha));
          const next = yield* store.append(t.repo, t.issue, kept, event, rules);
          const stop = "draftPr" in event ? yield* deliverDraft(t, next, guard) : undefined;
          return { event, next, stop };
        }));
        // A lane this event parked is already stopped. Resuming it retries the delivery and says why it cannot go.
        if (stop && next.lane._tag !== "Parked") return yield* move(t, next, stop);
        return yield* afterMove(t, kept, event, next);
      });
    if (lane._tag === "Triage" || lane._tag === "Plan")
      return yield* live(lane._tag, (issue) => issue.open ? intake(t, lane, issue)
        : Effect.succeed({ _tag: "Stuck", reason: `issue #${t.issue} is closed` } satisfies Event));
    if (lane._tag === "Review") {
      const closed = yield* stillOpen(t, lane.pr);
      if (closed !== null) return yield* move(t, kept, { _tag: "Stuck", reason: closed });
      const head = yield* tryOr(() => tipOf(t.root, homeOf(t, lane.pr))).pipe(Effect.orElseSucceed(() => null));
      if (head === null) return yield* move(t, kept, { _tag: "Stuck", reason: `the lane's commits are gone (${laneRef(t.issue)})` });
      if (head !== lane.sha) return yield* move(t, kept, { _tag: "HeadMoved", sha: head });
      const carried = yield* tryOr(() => carryOf(t, kept.events, lane)).pipe(Effect.orElseSucceed(() => null));
      if (carried !== null) return yield* move(t, kept, carried);
      return yield* live(lane._tag, (issue) => Effect.gen(function* () {
        const judged = yield* review(t, lane, issue, kept.events);
        const base = yield* tryOr(() => testedOn(t.root, lane.sha)).pipe(Effect.orElseSucceed(() => null));
        return judged._tag === "ReviewPassed" && base !== null ? { ...judged, base } : judged;
      }));
    }
    if (lane._tag === "Publish") return yield* move(t, kept, yield* publish(t, kept, lane, guard));
    if (lane._tag === "Exam") return yield* live(lane._tag, (issue) => writeExam(t, lane, issue, decisionsOf(kept.events), guard));
    if (lane._tag === "ExamReview") return yield* live(lane._tag, (issue) => reviewExam(t, lane, issue, kept.events));
    if (lane._tag === "ExamMerge") {
      const done = yield* mergeExam(t, lane, guard);
      return done === null ? { waiting: `CI is pending on the rule changes' PR #${lane.pr}` } : yield* move(t, kept, done);
    }
    if (lane._tag === "Tests") return yield* live(lane._tag, (issue) => writeTests(t, lane, issue, kept.events));
    if (lane._tag === "TestFindings") return yield* live(lane._tag, (issue) => testFindings(t, lane, issue, kept.events));
    if (lane._tag === "Mutate" || lane._tag === "AnswerMutants") {
      const head = yield* tryOr(() => tipOf(t.root, homeOf(t, lane.pr))).pipe(Effect.orElseSucceed(() => null));
      if (head === null) return yield* move(t, kept, { _tag: "Stuck", reason: `the lane's commits are gone (${laneRef(t.issue)})` });
      if (head !== lane.sha) return yield* move(t, kept, { _tag: "HeadMoved", sha: head });
      if (lane._tag === "Mutate") return yield* move(t, kept, yield* mutateAt(t, lane, kept.events));
      return yield* live(lane._tag, (issue) => answerMutants(t, lane, issue, kept.events));
    }
    if (lane._tag === "Ship") {
      const pr = yield* forge.pr(t.repo, lane.pr);
      if (pr.state === "closed") return yield* move(t, kept, { _tag: "Stuck", reason: `PR #${lane.pr} was closed` });
      if (pr.head !== lane.sha) return yield* move(t, kept, { _tag: "HeadMoved", sha: pr.head });
      const main = yield* tryOr(() => {
        fetchBase(t.root);
        return { tip: baseTip(t.root), tested: testedOn(t.root, lane.sha) };
      });
      if (main.tested !== main.tip) return yield* move(t, kept, { _tag: "MainMoved" });
      const ci = yield* watchCi(t, lane.pr, lane.sha);
      if (ci._tag === "Stuck") return yield* move(t, kept, ci);
      if (ci._tag === "Red") return yield* move(t, kept, { _tag: "CiFailed", sha: lane.sha, output: "output" in ci ? ci.output : redText(t.root, t.repo, ci.failed) });
      if (ci._tag === "Pending")
        return { waiting: `CI is pending on #${lane.pr}${ci.names.length ? `: ${ci.names.join(", ")}` : ""}` };
      const asked = yield* approvalAt(t, lane.pr, lane.sha, lane.approved).pipe(Effect.result);
      if (asked._tag === "Failure") return yield* move(t, kept, { _tag: "Stuck", reason: `could not tell whose yes the merge needs: ${asked.failure}` });
      const { exam, approval } = asked.success;
      if (approval._tag === "unknown")
        return yield* move(t, kept, { _tag: "Stuck", reason: `cannot tell whether CODEOWNERS' approval is given: it needs ${approval.wants.join("; ")}. Resume once it is.` });
      const needs = approval._tag === "missing" ? approval.wants : [];
      const [first, ...rest] = [...exam, ...needs.map((w) => `it needs ${w}`)];
      if (first !== undefined && !lane.approved) return yield* move(t, kept, { _tag: "MergeAsked", reasons: [first, ...rest] });
      if (needs.length)
        return yield* move(t, kept, { _tag: "Stuck", reason: `you said yes, and the merge still needs ${needs.join("; ")}. Resume once it has it.` });
      const proof = readyToMerge({ pr: lane.pr, sha: lane.sha, criteria: lane.brief.criteria, judged: lane.judged, head: pr.head, ci: ci._tag, ...main });
      if ("not" in proof)
        return yield* move(t, kept, { _tag: "Stuck", reason: `not merging PR #${lane.pr}: ${proof.not.join("; ")}. Resume with --recheck to check and review it again.` });
      const ready = proof.ready;
      const merging = once(
        t.repo,
        t.issue,
        {
          key: `merge:${ready.pr}:${ready.sha}`,
          look: forge.pr(t.repo, ready.pr).pipe(
            Effect.map((now) => (now.state === "merged" && now.head === ready.sha ? now.merged : null)),
            Effect.mapError((e) => e.why),
          ),
          send: forge.merge(t.repo, ready, t.config.ship.method).pipe(Effect.mapError((e) => e.why)),
          encode: String,
          decode: String,
        },
        guard,
      ).pipe(Effect.mapError((why) => new ForgeError({ operation: "merge", why })));
      return yield* merging.pipe(
        Effect.flatMap((sha) => move(t, kept, { _tag: "Merged", sha })),
        // The PR's closing line is the builder's to write, and a builder can get it wrong: close the issue here too.
        Effect.tap(() =>
          forge.closeIssue(t.repo, t.issue, "completed").pipe(Effect.catch((e) => Effect.logWarning(`merged, but could not close the issue: ${e.why}`))),
        ),
        Effect.catchTag("ForgeError", (e) =>
          Effect.gen(function* () {
            const behind = yield* tryOr(() => !prHasMain(t.root, lane.pr)).pipe(Effect.orElseSucceed(() => false));
            return yield* move(t, kept, behind ? { _tag: "MainMoved" } : { _tag: "Stuck", reason: `merge refused: ${e.why}` });
          }),
        ),
      );
    }
    return kept;
  });

/** Times a refused writer form is asked again: the box's wall is strict. */
const WRITER_ASKS = 2;

/** The branch the rule changes' PR is opened from. */
const rulesBranchOf = (t: Target): string => `${t.config.prefix}cirak-${t.issue}-rules`;

/** Each file of `files` as it reads at `sha`; one gone there is left out. */
const filesOf = (t: Target, sha: string, files: ReadonlyArray<string>) =>
  files.flatMap((path) => {
    const text = textAt(t.root, sha, path);
    return text === null ? [] : [{ path, text }];
  });

/**
 * The exam step (tea: stages/exam): the rule changes the plan lists, written whole by a lean writer that builds
 * nothing, committed on main's tip by code, and opened as a PR of their own. A redo is committed on the PR's head with
 * main's tip as a second parent, so the branch only moves forward and always holds main.
 */
const writeExam = (t: Target, lane: Extract<Lane, { _tag: "Exam" }>, issue: Ticket, decisions: ReturnType<typeof decisionsOf>, guard: Effect.Effect<void, StoreError, Store>) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const tip = yield* tryOr(() => {
      fetchBase(t.root);
      return baseTip(t.root);
    });
    const redo = lane.redo;
    const cwd = yield* tryOr(() => workspace(t.root, t.repo, t.issue, "Exam", { _tag: "Default" }));
    const prompt = examPrompt({
      issue: `#${t.issue} (${issue.title})`,
      ticket: issue,
      decisions,
      changes: lane.changes,
      redo: redo === null ? null : { note: redo.note, files: filesOf(t, redo.sha, lane.changes.map((c) => c.path)) },
    });
    const ran = yield* leanRead(t, "Exam", "plan", { cwd, tools: READ_TOOLS, prompt, form: examForm }, (form) => readExam(form, lane.changes), WRITER_ASKS);
    if ("stuck" in ran) return ran.stuck;
    const files = ran.value;
    const why = lane.changes.map((c) => `- ${c.path}: ${c.change} (why: ${c.why})`).join("\n");
    const sha = yield* tryOr(() => commitFiles(t.root, tip, files, `Rule changes for #${t.issue}\n\n${why}`, redo === null ? [tip] : [redo.sha, tip]));
    return { accept: Effect.gen(function* () {
      const branch = rulesBranchOf(t);
      yield* guard.pipe(Effect.mapError((e) => e.why));
      yield* tryOr(() => pushTo(t.root, branch, sha));
      const into = yield* forge.defaultBranch(t.repo).pipe(Effect.mapError((e) => e.why));
      const look = forge.prFor(t.repo, branch).pipe(Effect.mapError((e) => e.why));
      const body = `Rule changes for #${t.issue}, landed first: they merge before any test or code for it, once the owner says yes.\n\n${why}\n\nFor #${t.issue}\n`;
      const pr = yield* once(
        t.repo,
        t.issue,
        {
          key: `open:${branch}:${sha}`,
          look,
          send: look.pipe(
            Effect.flatMap((found) =>
              found !== null ? Effect.succeed(found) : forge.openPr(t.repo, { title: `Rule changes for #${t.issue}: ${issue.title}`, head: branch, base: into, body }).pipe(Effect.mapError((e) => e.why)),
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
    }) };
  }).pipe(Effect.catch((why: string) => Effect.succeed({ _tag: "Stuck", reason: `could not land the rule changes: ${why}` } satisfies Event)));

/**
 * The rule changes' merge, after the owner's yes (tea: `exam_merge`). Main is taken in first: a main that changed one
 * of the rule files sends them back to their writer; else a merge commit keeps the files the owner said yes to. Then
 * the checks and GitHub's CI, and the merge, sent once. Null: GitHub's CI still runs.
 */
/**
 * The rule changes' PR, checked and reviewed by code before the owner reads it (tea: stages/pipeline/exam-pull.ts,
 * `exam_review`): the checks at its head, red back to the writer; then one review against a line per change the plan
 * lists, judged by the rules on main. A finding sends them back to the writer with it.
 */
const reviewExam = (t: Target, lane: Extract<Lane, { _tag: "ExamReview" }>, issue: { title: string; body: string }, events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const pr = yield* forge.pr(t.repo, lane.pr).pipe(Effect.mapError((e) => e.why));
    if (pr.state !== "open") return { _tag: "Stuck", reason: `the rule changes' PR #${lane.pr} is ${pr.state}` } satisfies Event;
    if (pr.head !== lane.sha)
      return { _tag: "Stuck", reason: `the rule changes' PR #${lane.pr} is at ${short(pr.head)}, not ${short(lane.sha)} where the writer left it. Someone changed it; resume once it is back.` } satisfies Event;
    const checked = checkAt(t.root, lane.sha, t.config);
    if (checked._tag === "Red") return { _tag: "ExamRedo", note: `the checks failed on the rule changes:\n${checked.output}` } satisfies Event;
    if (checked._tag === "MainRed") return { _tag: "Stuck", reason: `main is already red: ${checked.name} fails on the default branch too.\n\n${checked.output}` } satisfies Event;
    if (checked._tag === "Broken") return { _tag: "Stuck", reason: checked.why } satisfies Event;
    const store = yield* Store;
    const noise = noiseOf(t.issue, events, yield* store.ratings(t.repo).pipe(Effect.mapError((e) => e.why)));
    const pack = yield* tryOr(() =>
      packReview(t.root, {
        issue: { number: t.issue, title: issue.title, body: issue.body },
        change: `the rule changes' own PR #${lane.pr}: the plan lists them, and they land before any of the issue's own work. Judge each line below against them`,
        head: lane.sha,
        criteria: examCriteria(lane.changes),
        plan: lane.brief.plan,
        deviations: [],
        decisions: decisionsOf(events),
        checks: t.config.checks.map((c) => c.name),
        noise,
      }),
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
  }).pipe(Effect.catch((why: string) => Effect.succeed({ _tag: "Stuck", reason: `could not review the rule changes: ${why}` } satisfies Event)));

const mergeExam = (t: Target, lane: Extract<Lane, { _tag: "ExamMerge" }>, guard: Effect.Effect<void, StoreError, Store>) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const pr = yield* forge.pr(t.repo, lane.pr).pipe(Effect.mapError((e) => e.why));
    if (pr.state === "merged" && pr.merged !== null) return { _tag: "ExamMerged", sha: pr.merged } satisfies Event;
    if (pr.state === "closed") return { _tag: "Stuck", reason: `the rule changes' PR #${lane.pr} was closed` } satisfies Event;
    if (pr.head !== lane.sha)
      return { _tag: "Stuck", reason: `the rule changes' PR #${lane.pr} is at ${short(pr.head)}, not ${short(lane.sha)} that you said yes to. Someone changed it; resume once it is back.` } satisfies Event;
    const main = yield* tryOr(() => {
      fetchBase(t.root);
      return { tip: baseTip(t.root), tested: testedOn(t.root, lane.sha) };
    });
    if (main.tested !== main.tip) {
      const moved = yield* tryOr(() => changedBetween(t.root, main.tested, main.tip).filter((f) => lane.files.includes(f)));
      if (moved.length) return { _tag: "ExamRedo", note: `main changed ${moved.join(", ")} since. Write each change again on main's version.` } satisfies Event;
      const merged = yield* tryOr(() => commitFiles(t.root, main.tip, filesOf(t, lane.sha, lane.files), `Take main into the rule changes for #${t.issue}`, [lane.sha, main.tip]));
      yield* guard.pipe(Effect.mapError((e) => e.why));
      yield* tryOr(() => pushTo(t.root, rulesBranchOf(t), merged));
      yield* untilHeadIs(t, lane.pr, merged);
      return { _tag: "ExamCaughtUp", sha: merged } satisfies Event;
    }
    if (t.config.github === null) {
      const checked = checkAt(t.root, lane.sha, t.config);
      if (checked._tag === "Red") return { _tag: "ExamRedo", note: `the checks failed on the rule changes:\n${checked.output}` } satisfies Event;
      if (checked._tag === "MainRed") return { _tag: "Stuck", reason: `main is already red: ${checked.name} fails on the default branch too.\n\n${checked.output}` } satisfies Event;
      if (checked._tag === "Broken") return { _tag: "Stuck", reason: checked.why } satisfies Event;
    }
    const ci = yield* watchCi(t, lane.pr, lane.sha).pipe(Effect.mapError((e) => e.why));
    if (ci._tag === "Stuck") return ci;
    if (ci._tag === "Red") return { _tag: "ExamRedo", note: `CI failed on the rule changes:\n${"output" in ci ? ci.output : redText(t.root, t.repo, ci.failed)}` } satisfies Event;
    if (ci._tag === "Pending") return null;
    const proof = readyRules({ pr: lane.pr, sha: lane.sha, head: pr.head, ci: ci._tag, ...main });
    if ("not" in proof) return { _tag: "Stuck", reason: `not merging the rule changes' PR #${lane.pr}: ${proof.not.join("; ")}` } satisfies Event;
    const ready = proof.ready;
    const sha = yield* once(
      t.repo,
      t.issue,
      {
        key: `merge:${ready.pr}:${ready.sha}`,
        look: forge.pr(t.repo, ready.pr).pipe(
          Effect.map((now) => (now.state === "merged" && now.head === ready.sha ? now.merged : null)),
          Effect.mapError((e) => e.why),
        ),
        send: forge.merge(t.repo, ready, t.config.ship.method).pipe(Effect.mapError((e) => e.why)),
        encode: String,
        decode: String,
      },
      guard,
    );
    yield* tryOr(() => fetchBase(t.root));
    return { _tag: "ExamMerged", sha } satisfies Event;
  }).pipe(Effect.catch((why: string) => Effect.succeed({ _tag: "Stuck", reason: `could not merge the rule changes: ${why}` } satisfies Event)));


/** Where the test writer may write at `sha`: `[tests] includes`, and the files there it covers, which exist. */
const boxAt = (t: Target, sha: string) => {
  const includes = t.config.tests.includes;
  const included = includedBy(includes);
  return { includes, taken: filesAt(t.root, sha).filter(included) };
};

/**
 * The test writer's first job (tea: test-writer/machine.ts): one test per property, written lean against the default
 * branch, committed there by code, and run there. Each test's result is checked against its property; a surprise asks
 * the owner. The commit is saved on the lane, and the build starts from it.
 */
const writeTests = (t: Target, lane: Extract<Lane, { _tag: "Tests" }>, issue: Ticket, events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const base = yield* tryOr(() => {
      fetchBase(t.root);
      return baseTip(t.root);
    });
    const box = yield* tryOr(() => boxAt(t, base));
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
    const cwd = yield* tryOr(() => workspace(t.root, t.repo, t.issue, "Tests", { _tag: "Default" }));
    const prompt = writerPrompt({
      issue: `#${t.issue} (${issue.title})`,
      ticket: issue,
      plan: lane.brief.plan,
      base,
      on: "default",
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
    // A commit on the default branch starts from a clean tip: re-attach every owner-redo file the draft did not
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
    const tested = testsAt(t.root, sha, t.config);
    if (tested._tag === "Broken") return { _tag: "Stuck", reason: `could not run the tests on the default branch: ${tested.why}` } satisfies Event;
    const read = readRun(lane.brief.properties, drafted, resultsOf(tested.report, drafted.tests));
    // Carry forward every file from an owner redo, so a broken retry still shows their text on the next prompt.
    const files = [...new Set([...(redo?.files ?? []), ...drafted.files.map((f) => f.path)])];
    // A carried redo file is in the commit too, so it must load, as on the findings path (loadBroke).
    const crashed = loadBroke(tested.report, files);
    // Keep the broken draft on the lane ref so a long park + git prune still has its files for the writer's redo.
    if ("missing" in read || crashed.length > 0) {
      const focus = [...new Set([...drafted.files.map((f) => f.path), ...crashed])];
      return { _tag: "TestsBroke", draftPr: null, sha, files, output: diagnosticOf(tested.report, tested.output, focus) } satisfies Event;
    }
    const [first, ...rest] = read.found;
    return {
      _tag: "TestsWritten",
      draftPr: null,
      sha,
      // Every file in the commit, carried redo files included, so the builder's change guard covers them all.
      files,
      checked: read.checked,
      ...(first ? { found: [first, ...rest] } : {}),
    } satisfies Event;
  }).pipe(Effect.catch((why: string) => Effect.succeed({ _tag: "Stuck", reason: `could not write the tests: ${why}` } satisfies Event)));

/**
 * The test writer's job after a failed review (tea: routes.ts:332, the writer goes first, since the builder cannot add a
 * test): one test per finding, written lean on the lane's head, committed there by code, and run there. Each must fail.
 * A surprise asks the owner. The commit goes on the lane, and the fix starts from it. A redo writes on top of the last
 * tests, and may write their files again.
 */
const testFindings = (t: Target, lane: Extract<Lane, { _tag: "TestFindings" }>, issue: Ticket, events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const fixing = lane.fixing;
    const home = homeOf(t, fixing.pr);
    const base = yield* tryOr(() => tipOf(t.root, home));
    const redo = lane.redo;
    const box = yield* tryOr(() => boxAt(t, base));
    // The writer may rewrite owner-redo files and tests added since that redo. Show their latest text.
    const since =
      redo === null
        ? []
        : yield* tryOr(() => changedBetween(t.root, redo.sha, base).filter(includedBy(box.includes)));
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
    const tested = testsAt(t.root, sha, t.config);
    if (tested._tag === "Broken") return { _tag: "Stuck", reason: `could not run the tests on the lane: ${tested.why}` } satisfies Event;
    const read = readRun(properties, drafted, resultsOf(tested.report, drafted.tests));
    // Carry forward every findings file already on the lane (as TestsWritten does), so a broken retry cannot drop one.
    const files = [...new Set([...rewrite, ...drafted.files.map((f) => f.path)])];
    const crashed = loadBroke(tested.report, files);
    if ("missing" in read || crashed.length > 0) {
      const focus = [...new Set([...drafted.files.map((f) => f.path), ...crashed])];
      return { _tag: "TestsBroke", draftPr: fixing.pr, sha, files, output: diagnosticOf(tested.report, tested.output, focus) } satisfies Event;
    }
    const [first, ...rest] = read.found;
    return {
      _tag: "TestsWritten",
      draftPr: fixing.pr,
      sha,
      files,
      checked: read.checked,
      ...(first ? { found: [first, ...rest] } : {}),
    } satisfies Event;
  }).pipe(Effect.catch((why: string) => Effect.succeed({ _tag: "Stuck", reason: `could not write the tests for the findings: ${why}` } satisfies Event)));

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
const mutateAt = (t: Target, lane: Extract<Lane, { _tag: "Mutate" }>, events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const diff = yield* tryOr(() => {
      fetchBase(t.root);
      return diffOf(t.root, lane.sha);
    });
    const tests = includedBy(t.config.tests.includes);
    const spans = spansOf(addedLines(diff).filter((a) => !tests(a.path)));
    const none = { found: 0, ignored: 0, ran: 0, killed: 0, compileErrors: 0, survived: [] };
    const ran = spans.length === 0 ? none : withCopy(t.root, lane.sha, t.config, (copy) => mutateIn(copy, spans, { seed: t.issue, most: t.config.mutation.most }, t.config));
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
const answerMutants = (t: Target, lane: Extract<Lane, { _tag: "AnswerMutants" }>, issue: Ticket, events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const box = yield* tryOr(() => boxAt(t, lane.sha));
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
      ...(files.length > 0 && { draftPr: lane.pr }),
      _tag: "MutantsAnswered",
      sha,
      files,
      killed: d.tests.map((x) => x.mutant),
      cannot: d.cannot,
      noise: d.noise,
    });
    if (d.tests.length === 0) return answered(lane.sha, []);
    const sha = yield* tryOr(() => commitFiles(t.root, lane.sha, d.files, `Tests that kill mutants for #${t.issue}\n\nBy çırak's test writer, one per mutant that lived.${saidOf(d)}`));
    const checked = withCopy(t.root, sha, t.config, (copy) => {
      const tested = testsIn(copy, t.config);
      if (tested._tag === "Broken") return { broken: tested.why };
      const green = new Set(
        resultsOf(tested.report, d.tests.map((x) => ({ property: x.mutant, file: x.file, name: x.test })))
          .filter((r) => r.result === "green")
          .map((r) => r.property),
      );
      const lines = d.tests.map((x) => ({ ...placeIn(x.mutant), text: "" })).map((p) => ({ path: p.file, line: p.line, text: p.text }));
      const again = mutateIn(copy, spansOf(lines), { seed: t.issue, most: Number.MAX_SAFE_INTEGER }, t.config);
      if ("broken" in again) return { broken: again.broken };
      const lived = new Set(again.survived.map((m) => m.mutant));
      return { missed: d.tests.filter((x) => !green.has(x.mutant) || lived.has(x.mutant)).map((x) => x.mutant) };
    });
    if ("_tag" in checked) return { _tag: "Stuck", reason: `could not check the writer's tests: ${checked.why}` } satisfies Event;
    if ("broken" in checked) return { _tag: "Stuck", reason: `could not check the writer's tests: ${checked.broken}` } satisfies Event;
    const [first, ...rest] = checked.missed;
    if (first !== undefined) return { _tag: "MutantsMissed", mutants: [first, ...rest] } satisfies Event;
    return answered(sha, d.files.map((f) => f.path));
  }).pipe(Effect.catch((why: string) => Effect.succeed({ _tag: "Stuck", reason: `could not answer the mutants: ${why}` } satisfies Event)));

/**
 * Puts the reviewed lane on origin and opens its PR, with the builder's summary and every deviation. A PR already open
 * from the branch (a retried Publish) is taken, not opened twice.
 */
const publish = (t: Target, kept: Kept, lane: Extract<Lane, { _tag: "Publish" }>, guard: Effect.Effect<void, StoreError, Store>) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const home = homeOf(t, null);
    const head = yield* tryOr(() => tipOf(t.root, home));
    if (head !== lane.sha) return { _tag: "Stuck", reason: `the lane moved to ${short(head)} after its review at ${short(lane.sha)}. Resume with --recheck.` } satisfies Event;
    yield* tryOr(() => publishLane(t.root, home, lane.sha));
    const built = kept.events.findLast((e) => e._tag === "Built");
    const summary = built?._tag === "Built" ? (built.summary ?? "") : "";
    const issue = yield* forge.issue(t.repo, t.issue).pipe(Effect.mapError((e) => e.why));
    const into = yield* forge.defaultBranch(t.repo).pipe(Effect.mapError((e) => e.why));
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
                  .openPr(t.repo, { title: issue.title, head: home.branch, base: into, body: prBodyOf({ summary, deviations: lane.brief.deviations, notes: lane.brief.notes ?? [] }, t.issue) })
                  .pipe(Effect.mapError((e) => e.why)),
          ),
        ),
        encode: String,
        decode: Number,
      },
      guard,
    );
    yield* untilHeadIs(t, pr, lane.sha);
    return { _tag: "Published", pr } satisfies Event;
  }).pipe(
    Effect.catch((why: string) =>
      Effect.succeed({ _tag: "Stuck", reason: `could not open the PR: ${why}. Fix it, then resume.` } satisfies Event),
    ),
  );

/** What `next` answers: the step an agent or a person must take, or that the lane is finished. */
export type Next =
  | {
      readonly mover: "agent";
      readonly attempt: string;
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
    }
  | { readonly mover: "nobody"; readonly step: Step; readonly at: number; readonly result: string }
  /** Code waits on GitHub (CI): run `next` again. */
  | { readonly mover: "wait"; readonly step: Step; readonly at: number; readonly why: string };

const stepModel: Record<AgentLane["_tag"], AgentStep> = {
  Build: "build",
  Fix: "fix",
};

const answer = (t: Target, kept: Kept, guard: Effect.Effect<void, StoreError, Store>) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const lane = kept.lane;
    const at = kept.events.length;
    switch (lane._tag) {
      case "Build":
      case "Fix": {
        const info = yield* forge.issue(t.repo, t.issue);
        const store = yield* Store;
        const attempt = randomUUID();
        // A takeover can land during the issue read. The lane changes hands under this lock, so only the holder assigns.
        yield* store.exclusive(t.repo, t.issue, guard.pipe(
          Effect.andThen(store.assign(t.repo, t.issue, kept, { attempt, ...fingerprint(info) })),
        ));
        // Keep discarded fix instructions out of the retry's chat, even across a park and resume.
        const lastBuilderUse = kept.events.findLast((e) => e._tag === "Built" || e._tag === "TaskBuilt" || (e._tag === "IssueChanged" && e.step === "Fix"));
        const model = t.config.agents[stepModel[lane._tag]];
        return {
          mover: "agent",
          attempt,
          step: lane._tag,
          at,
          target: targetOf(model.model),
          backup: targetOf(model.backup),
          brief: briefOf(lane, t.repo, t.issue, info, t.config, decisionsOf(kept.events), attempt),
          ...(kept.assigned || lastBuilderUse?._tag === "IssueChanged" ? {} : followUpOf(lane, t.repo, t.issue, t.config, decisionsOf(kept.events), info, attempt)),
        } satisfies Next;
      }
      case "AwaitPlanOk":
        return {
          mover: "person",
          step: lane._tag,
          at,
          ask: `Approve this plan?\n\n${lane.plan}`,
          say: ["approve", "changes --note <what to change>"],
        } satisfies Next;
      case "AwaitShipOk":
        return {
          mover: "person",
          step: lane._tag,
          at,
          ask: `Checks and review passed on #${lane.pr}.${lane.reasons.length ? ` It needs your yes because ${lane.reasons.join("; and ")}.` : ""} Merge it?`,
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
          ask: `The plan's rule changes are open as #${lane.pr}. They merge first, before any test or code:\n${lane.changes.map((c) => `- ${c.path}: ${c.change} (why: ${c.why})`).join("\n")}\n\nMerge them?`,
          say: ["approve", "changes --note <what to change>"],
        } satisfies Next;
      case "AwaitTestsOk":
        return {
          mover: "person",
          step: lane._tag,
          at,
          ask: `The tests ${lane.fixing === null ? "written first" : "for the review's findings"} did not all do as their property says:\n${lane.found.map((f) => `- ${f.property}: ${SURPRISE_WORDS[f.for]}${f.why ? ` (${f.why})` : ""}`).join("\n")}\n\nBuild on them anyway, or send them back to the writer?`,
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
      case "Parked":
        return {
          mover: "person",
          step: lane._tag,
          at,
          ask: `Stopped: ${lane.reason}`,
          say:
            lane.from._tag === "AnswerMutants"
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
          say: ["answer --text <their words>"],
        } satisfies Next;
      case "Done":
        return {
          mover: "nobody",
          step: lane._tag,
          at,
          result: `merged #${lane.pr} as ${short(lane.sha)}`,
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
      case "Mutate":
      case "AnswerMutants":
      case "Publish":
      case "Ship":
        return yield* Effect.die(`next stopped at the code step ${lane._tag}`);
    }
  });

/** Once a lane is finished, reads what its T3 children (build, fix) spent from Claude Code's logs, and keeps it once. */
const keepChildSpends = (t: Target) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const forge = yield* Forge;
    const spent = yield* store.spent(t.repo, t.issue);
    if (spent.some((s) => s.step === "Build" || s.step === "Fix")) return;
    const issue = yield* forge.issue(t.repo, t.issue);
    for (const spend of childSpends(t.root, issue.url)) yield* store.spend(t.repo, t.issue, spend);
  }).pipe(Effect.catch((e) => Effect.logWarning(`could not read the children's spend: ${e.why}`)));

/**
 * Gives the issue's lane to the operator `id` for `ttl`, by its lease (lock.ts), so two operators never run one lane.
 * Refused while another holds a lease that has not run out, unless `takeOver`: the owner says the other is gone.
 * Answers the lease's fence.
 */
export const claim = (t: Target, id: string, takeOver: boolean, ttl = CODE_TTL) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const { lease, rev } = yield* store.lease(t.repo, t.issue);
    const got = claimOf(lease, id, Date.now(), ttl, takeOver);
    if ("held" in got)
      return yield* refuse(
        `issue #${t.issue} is run by another operator (${got.held.slice(0, 8)}) until ${new Date(got.until).toISOString()}. If that one is gone, wait for its lease to run out, or take it over now: cirak operator --issue ${t.issue} --take-over`,
      );
    yield* store.hold(t.repo, t.issue, got.lease, rev);
    return got.lease.fence;
  });

/** Lets the lane go, if `id` holds it. */
const release = (t: Target, id: string) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const { lease, rev } = yield* store.lease(t.repo, t.issue);
    if (lease?.holder === id) yield* store.hold(t.repo, t.issue, { holder: null, until: 0, fence: lease.fence }, rev);
  });

/** Refused when `id` no longer holds the lane under `fence`: another operator took it, and this one must write nothing more. */
const stillHolds = (t: Target, id: string, fence: number) =>
  Effect.gen(function* () {
    const { lease } = yield* (yield* Store).lease(t.repo, t.issue);
    const at = Date.now();
    if (!holds(lease, id, fence, at)) return yield* refuse(`this operator no longer holds issue #${t.issue}'s lane: ${lostWhy(lease, id, at)}. Stop here.`);
  });

/**
 * Runs code steps until an agent or a person must act, and says what that is. `operator`: the id of the operator
 * running it, which must hold the lane; null when the owner runs it by hand. While code runs, the lease is renewed every
 * third of its time; when an agent or a person has the step, it is held for as long as they may take.
 */
export const next = (t: Target, operator: string | null = null) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const forge = yield* Forge;
    // Manual runs have no lease to renew, but a takeover must still invalidate their work.
    const fence = operator === null ? (yield* store.lease(t.repo, t.issue)).lease?.fence ?? 0 : yield* claim(t, operator, false);
    const renewing =
      operator === null
        ? null
        : yield* Effect.forkChild(Effect.forever(Effect.sleep(CODE_TTL / 3).pipe(Effect.andThen(claim(t, operator, false)))));
    const guard = operator === null
      ? Effect.gen(function* () {
          const { lease } = yield* store.lease(t.repo, t.issue);
          if ((lease?.fence ?? 0) !== fence) return yield* refuse("another operator took over this manual run");
        })
      : stillHolds(t, operator, fence);
    let kept = yield* store.read(t.repo, t.issue, rulesOf(t.config));
    // Recover a crash between the writer append and its Git delivery before assigning work.
    if (lastDraft(kept) >= 0 && moverOf(kept.lane) !== "nobody" && kept.lane._tag !== "Parked") {
      kept = yield* store.exclusive(t.repo, t.issue, Effect.gen(function* () {
        yield* guard;
        const current = yield* store.read(t.repo, t.issue, rulesOf(t.config));
        if (moverOf(current.lane) === "nobody" || current.lane._tag === "Parked") return current;
        const stop = yield* deliverDraft(t, current, guard);
        return stop ? yield* move(t, current, stop) : current;
      }));
    }
    if (kept.lane._tag === "Fix" && kept.events.at(-1)?._tag === "IssueChanged") {
      const reason = yield* stillOpen(t, kept.lane.pr);
      if (reason !== null) kept = yield* move(t, kept, { _tag: "Stuck", reason });
    }
    if (kept.events.length === 0) {
      yield* forge
        .setLabel(t.repo, t.issue, labelOf(kept.lane), LABEL_PREFIX)
        .pipe(Effect.catch((e) => Effect.logWarning(`could not label the issue: ${e.why}`)));
    }
    let waiting: string | null = null;
    while (moverOf(kept.lane) === "code") {
      yield* guard;
      const ran = yield* runCode(t, kept, guard);
      if ("waiting" in ran) {
        waiting = ran.waiting;
        break;
      }
      kept = ran;
    }
    if (renewing !== null) yield* Fiber.interrupt(renewing);
    yield* guard;
    const mover = moverOf(kept.lane);
    if (mover === "nobody") yield* keepChildSpends(t);
    if (mover === "nobody") sweep(t.root, t.repo, t.issue, kept.lane._tag === "Done" ? kept.lane.pr : null);
    if (operator !== null) yield* mover === "nobody" ? release(t, operator) : claim(t, operator, false, waiting === null ? WAIT_TTL : CODE_TTL);
    if (waiting !== null) return { mover: "wait", step: kept.lane._tag, at: kept.events.length, why: waiting } satisfies Next;
    return yield* answer(t, kept, guard);
  });

const refuse = (why: string) => Effect.fail(new StoreError({ why }));

/** Validate ownership before creating a copy or consuming a result. */
export const checkAttempt = (kept: Kept, attempt: string) => {
  const step = kept.lane._tag;
  const issued = kept.assignment;
  if ((step !== "Build" && step !== "Fix") || issued?.attempt !== attempt)
    return refuse("invalid or superseded attempt: request a fresh assignment");
  // The fingerprint comes from the ledger, so a child cannot substitute the issue it saw.
  return Effect.succeed({ step, titleHash: issued.titleHash, bodyHash: issued.bodyHash });
};

const verifyChild = (t: Target, kept: Kept, attempt: string) =>
  Effect.gen(function* () {
    const { step, titleHash, bodyHash } = yield* checkAttempt(kept, attempt);
    const drop = yield* verifyIssue(t, kept, step, { titleHash, bodyHash });
    return drop ? (yield* move(t, kept, drop)).lane : null;
  });

/** An agent's result for the step it ran. Refused unless the lane is at that step and the event is one it takes. */
export const record = (t: Target, step: string, event: Event, attempt: string) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const kept = yield* store.read(t.repo, t.issue, rulesOf(t.config));
    if (kept.lane._tag !== step) return yield* refuse(`the lane is at ${kept.lane._tag}, not ${step}`);
    const allowed: ReadonlyArray<string> | undefined = (agentEvents as Record<string, ReadonlyArray<string>>)[step];
    if (!allowed?.includes(event._tag))
      return yield* refuse(`${step} records one of ${allowed?.join(", ") ?? "nothing"}`);
    const dropped = yield* verifyChild(t, kept, attempt);
    return dropped ?? (yield* move(t, kept, event)).lane;
  });

const gitOr = <A>(f: () => A) => Effect.try({ try: f, catch: (e) => new StoreError({ why: e instanceof Error ? e.message : String(e) }) });

/** The lane's branch on origin: Publish pushes the reviewed work here, and opens the PR from it. */
export const branchOf = (t: Target): string => `${t.config.prefix}cirak-${t.issue}`;

// The append accepts the commit before Git sees it. If interrupted, Check finishes the same
// delivery before reading the lane tip. A later push containing the commit must never be rewound.
const deliverChild = (t: Target, kept: Kept, guard: Effect.Effect<void, StoreError, Store>) =>
  Effect.gen(function* () {
    if (kept.lane._tag !== "Check") return;
    // Both initial delivery and recovery must respect a PR closed during the child's last issue read.
    const open = stillOpen(t, kept.lane.pr).pipe(Effect.provideService(Forge, yield* Forge));
    const closed = yield* open;
    if (closed !== null) return { _tag: "Stuck", reason: closed } satisfies Event;
    const event = kept.events.at(-1);
    if ((event?._tag !== "Built" && event?._tag !== "TaskBuilt" && event?._tag !== "Fixed") || !event.sha) return;
    const sha = event.sha;
    const home = homeOf(t, kept.lane.pr);
    // A descendant already includes the fix. Only an ancestor can take a fast-forward.
    // Remember a competing tip as the delivery outcome so a restart can reassign the fix.
    const inspect = tryOr(() => {
      if (!home.published) return savedLocally(t.root, t.issue, sha) ? sha : null;
      const ref = tipOf(t.root, home);
      if (contains(t.root, sha, ref)) return sha;
      return event._tag === "Fixed" && !contains(t.root, ref, sha) ? ref : null;
    });
    // Intent recording can race a close even if the owner keeps the branch.
    const beforePush = open.pipe(
      Effect.mapError((e) => new StoreError({ why: e.why })),
      Effect.flatMap((reason) => reason === null ? guard : refuse(reason)),
    );
    const result = yield* once(t.repo, t.issue, {
      key: `child:${kept.revision}:${sha}`,
      look: inspect,
      send: tryOr(() => home.published ? saveLane(t.root, home, sha) : deliverLocal(t.root, t.issue, sha)).pipe(
        Effect.as(sha),
        Effect.catch((why) => inspect.pipe(Effect.flatMap((head) => head === null ? Effect.fail(why) : Effect.succeed(head)))),
      ),
      encode: String,
      decode: String,
    }, beforePush).pipe(Effect.result);
    if (result._tag === "Failure") {
      // The PR may have closed and lost its branch while the delivery intent was being recorded.
      const reason = yield* open;
      if (reason !== null) return { _tag: "Stuck", reason } satisfies Event;
      return yield* refuse(result.failure);
    }
    if (result.success !== sha) return { _tag: "FixDiverged", sha, head: result.success } satisfies Event;
  });

const childHead = (t: Target, at: string) =>
  Effect.gen(function* () {
    const head = yield* gitOr(() => headOf(at));
    if (!(yield* gitOr(() => inProject(t.root, head))))
      return yield* refuse(`your copy's commit ${short(head)} is not in the project's git: work in the copy \`cirak workspace\` gives`);
    return head;
  });

/**
 * A builder is done: code saves its copy's commits on the lane, on this machine. After a split plan's last task, or a
 * plan built as one, it keeps Built with the report's summary, for the PR that Publish opens once checks and review
 * pass; after an earlier task it keeps TaskBuilt, and the next task's builder starts from the lane. `at` is the
 * builder's copy.
 */
export const built = (t: Target, at: string, report: Report, attempt: string) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const kept = yield* store.read(t.repo, t.issue, rulesOf(t.config));
    const lane = kept.lane;
    if (lane._tag !== "Build") return yield* refuse(`the lane is at ${lane._tag}, not Build`);
    const dirty = yield* gitOr(() => uncommitted(at));
    if (dirty.length > 0) return yield* refuse(`commit your changes first:\n${dirty.join("\n")}`);
    let nothing: string | null = null;
    const tests = lane.brief.tests;
    if (lane.task === 0 && tests === null) {
      if ((yield* gitOr(() => aheadOfBase(at))) === 0) return yield* refuse("nothing is committed on top of the default branch");
    } else {
      const tip = yield* gitOr(() => tipOf(t.root, homeOf(t, null)));
      const what = lane.task === 0 ? "the tests' commit" : "the last task's commits";
      if (!(yield* gitOr(() => contains(at, tip)))) return yield* refuse(`your copy does not have ${what} (${short(tip)}): start from \`cirak workspace\``);
      // Nothing new on top: what the task asks is already built. The lane asks the owner whether to go on (tea's no_change).
      if ((yield* gitOr(() => headOf(at))) === tip) nothing = report.summary || `nothing is committed on top of ${what}`;
    }
    if (tests !== null) {
      const changed = yield* gitOr(() => changedSince(at, tests.sha, tests.files));
      const silent = silentTestChanges(changed, [...lane.brief.deviations, ...report.deviations]);
      if (silent.length)
        return yield* refuse(
          `you changed the tests written first: ${silent.join(", ")}. Undo that, or, if it is truly needed, add a deviation that names each file and says why.`,
        );
    }
    const sha = yield* childHead(t, at);
    const dropped = yield* verifyChild(t, kept, attempt);
    if (dropped) return dropped;
    if (nothing !== null) return (yield* move(t, kept, { _tag: "BuiltNothing", says: nothing })).lane;
    const deviations = said(report);
    if (lane.task < buildsOf(lane.brief) - 1) return (yield* move(t, kept, { _tag: "TaskBuilt", sha, ...deviations })).lane;
    return (yield* move(t, kept, { _tag: "Built", sha, summary: report.summary, ...deviations })).lane;
  });

/** The fixer is done: code saves its copy on the lane (and pushes it, once the PR is open) and keeps Fixed. Refused if the copy is behind the lane. */
export const fixed = (t: Target, at: string, report: Report, attempt = "") =>
  Effect.gen(function* () {
    const store = yield* Store;
    const kept = yield* store.read(t.repo, t.issue, rulesOf(t.config));
    const lane = kept.lane;
    if (lane._tag !== "Fix") return yield* refuse(`the lane is at ${lane._tag}, not Fix`);
    const dirty = yield* gitOr(() => uncommitted(at));
    if (dirty.length > 0) return yield* refuse(`commit your changes first:\n${dirty.join("\n")}`);
    const fetched = yield* gitOr(() => tipOf(t.root, homeOf(t, lane.pr))).pipe(Effect.result);
    const head = yield* childHead(t, at);
    const behind = fetched._tag === "Success" && !(yield* gitOr(() => contains(at, fetched.success)));
    if (fetched._tag === "Failure" || behind || head === fetched.success) {
      // A closed PR takes precedence over repair instructions, even if its branch survived.
      const before = yield* checkAttempt(kept, attempt);
      const drop = yield* verifyIssue(t, kept, "Fix", before);
      const current = drop ? yield* move(t, kept, drop) : kept;
      if (current.lane._tag !== "Fix") return current.lane;
      const closed = yield* stillOpen(t, lane.pr);
      if (closed !== null) return (yield* move(t, current, { _tag: "Stuck", reason: closed })).lane;
      if (drop) return current.lane;
      if (fetched._tag === "Failure") return yield* Effect.fail(fetched.failure);
      if (head === fetched.success) return yield* refuse("nothing new is committed on top of the lane");
      return yield* refuse(
        `your copy does not have the lane's head ${short(fetched.success)}: run \`git rebase ${laneRef(t.issue)}\`, then again`,
      );
    }
    const accepted = lane.delivery?.sha;
    if (accepted && !(yield* gitOr(() => includesFix(at, accepted, head))))
      return yield* refuse(`your copy is missing the previous accepted fix: merge ${accepted}, preserve both changes and retry`);
    if (lane.problem.from === "main" && !(yield* gitOr(() => hasFetchedMain(at))))
      return yield* refuse("the default branch is not merged in yet: run `git merge refs/cirak/base`, resolve, commit, then again");
    // The builder may not change the test writer's tests for the findings (tea), unless a deviation says why.
    const tests = lane.problem.from === "review" ? lane.problem.tests : undefined;
    if (tests !== undefined) {
      const changed = yield* gitOr(() => changedSince(at, tests.sha, tests.files));
      const silent = silentTestChanges(changed, [...lane.brief.deviations, ...report.deviations]);
      if (silent.length)
        return yield* refuse(
          `you changed the tests written for the findings: ${silent.join(", ")}. Undo that, or, if it is truly needed, add a deviation that names each file and says why.`,
        );
    }
    const dropped = yield* verifyChild(t, kept, attempt);
    if (dropped) return dropped;
    return (yield* move(t, kept, { _tag: "Fixed", sha: head, summary: report.summary, ...said(report) })).lane;
  });

/**
 * The event index of the review a rating should bind to: for a carried ReviewPassed, walk each `carried` SHA back to
 * the non-carried original, matching advice and judged so two reviews that shared a commit stay distinct. Null when the
 * origin cannot be found — never the copy itself. Pure.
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
        JSON.stringify(e.advice ?? []) === advice &&
        JSON.stringify(e.judged ?? []) === judged,
    );
    if (prev < 0) return null;
    at = prev;
  }
  return null;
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
    const last = kept.events.findLastIndex((e) => e._tag === "ReviewFailed" || (e._tag === "ReviewPassed" && (e.advice?.length ?? 0) > 0));
    if (last < 0) return yield* refuse(`issue #${t.issue} has no review finding to rate`);
    const at = ratingAt(kept.events, last);
    if (at === null) return yield* refuse(`the carried review's original is not on this lane; cannot rate a copy`);
    const review = kept.events[at]!;
    const findings =
      review._tag === "ReviewFailed" ? [...review.findings, ...(review.advice ?? [])] : review._tag === "ReviewPassed" ? (review.advice ?? []) : [];
    const text = findings[finding - 1];
    if (text === undefined) return yield* refuse(`the last review has ${findings.length} findings, not ${finding}`);
    const rule = ruleOf(text);
    if (rule === null) return yield* refuse(`finding ${finding} is not under a rubric check (a done-when line, a deviation, a repo rule or a decision): it is not rated`);
    yield* store.rate(t.repo, { issue: t.issue, at: at + 1, finding, rule, as });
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

/** What "approve" means where the lane waits: the plan, the tests, the mutants, a decision, or the merge. */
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
    case "Parked":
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
    default:
      return { _tag: "PlanChangesAsked", note };
  }
};

/** What a person says. `approve` and `changes` answer whatever the lane waits on. */
export const say = (
  t: Target,
  words:
    | "approve"
    | "resume"
    | "recheck"
    | { readonly changes: string }
    | { readonly answer: string }
    | { readonly close: string; readonly keepIssue: boolean },
) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const kept = yield* store.read(t.repo, t.issue, rulesOf(t.config));
    // Closing is not an answer to what the lane waits on: the owner may close it at any step before the end.
    if (typeof words === "object" && "close" in words) {
      if (kept.lane._tag === "Done" || kept.lane._tag === "Closed") return yield* refuse(`the lane has already ended (${kept.lane._tag})`);
      const closed = (yield* move(t, kept, { _tag: "ClosedByOwner", why: words.close, keepIssue: words.keepIssue })).lane;
      if (!words.keepIssue) {
        const forge = yield* Forge;
        yield* forge
          .closeIssue(t.repo, t.issue, "not_planned")
          .pipe(Effect.catch((e) => Effect.logWarning(`closed the lane, but could not close the issue: ${e.why}`)));
      }
      return closed;
    }
    const event: Event | null =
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
    return (yield* move(t, kept, event)).lane;
  });

export const status = (t: Target) =>
  Effect.gen(function* () {
    const store = yield* Store;
    return yield* store.read(t.repo, t.issue, rulesOf(t.config));
  });

/** Every lane on the ledger, summed up: outcomes, spend by step, fix rounds, stalls, findings by rule, runs off their model. */
export const report = (config: Config) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const lanes = yield* store.lanes();
    const facts = yield* Effect.forEach(lanes, (l) =>
      Effect.gen(function* () {
        const [owner = "", name = ""] = l.repo.split("/");
        const repo = { owner, name };
        return { ...l, events: yield* store.history(repo, l.issue), spends: yield* store.spent(repo, l.issue) };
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
