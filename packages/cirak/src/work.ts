/**
 * What the commands do with a lane: move it by one event and tell GitHub, run the code steps, and say what is next.
 * `next` runs every code step (checks, merge) itself and stops only where an agent or a person must act.
 */
import { Effect, Fiber } from "effect";
import { CODE_TTL, claimOf, holds, WAIT_TTL } from "./lock.ts";
import { once } from "./writes.ts";
import { type AgentLane, briefOf, followUpOf } from "./briefs.ts";
import { checkAt, runCheck } from "./check.ts";
import { isTestPath, silentTestChanges } from "./tests.ts";
import { mutate, rangesOf } from "./mutation.ts";
import { overviewOf } from "./overview.ts";
import { addedLines } from "./exam.ts";
import { type Ci, ciOf, redText } from "./ci.ts";
import { approvalOf, CODEOWNERS_FILES, ownerRulesOf } from "./codeowners.ts";
import { examReasons } from "./exam.ts";
import { criteriaOf, listOf } from "./criteria.ts";
import { readyToMerge } from "./ready.ts";
import { Lean, type LeanAsk, type LeanError, READ_TOOLS } from "./lean.ts";
import { childSpends } from "./logs.ts";
import {
  aheadOfBase,
  catchUp,
  changedFiles,
  changedSince,
  committed,
  diffOf,
  contains,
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
  publishLane,
  saveLane,
  sweep,
  tipOf,
  uncommitted,
  workspace,
} from "./local.ts";
import { deviationsText, prBodyOf, type Report } from "./report.ts";
import { eventOfPlan, eventOfTriage, MAX_OTHERS, packIntake, planForm, planPrompt, triageForm, triagePrompt } from "./intake.ts";
import { briefOf as reviewBriefOf, decisionsOf, gateReview, packReview, readSheet, reviewForm, reviewPrompt, ruleOf, verdictOf } from "./review.ts";
import { foundOf, type Found, mergedOf, modeOf, NONE, type RatingWord, talliesOf } from "./ratings.ts";
import { KINDS, rubricFor } from "./rubric.ts";
import { type AgentStep, type Config, rulesOf, type Target as T3Target, targetOf, testCheckOf } from "./config.ts";
import { Forge, ForgeError, type Repo } from "./forge.ts";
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
    case "Parked":
      return `${LABEL_PREFIX}needs-you`;
    default:
      return `${LABEL_PREFIX}${lane._tag.toLowerCase()}`;
  }
};

const short = (sha: string) => sha.slice(0, 7);
const numbered = (lines: ReadonlyArray<string>, from = 0) => lines.map((line, i) => `${from + i + 1}. ${line}`).join("\n");

/** What a review's comment ends with: what it questions of the owner's decisions, and what it did not look at. */
const reviewTail = (event: { readonly disputes?: ReadonlyArray<string>; readonly skipped?: ReadonlyArray<string> }) =>
  `${event.disputes?.length ? `\n\nThe review questions a decision you made. Say in your chat which stands:\n${event.disputes.map((d) => `- ${d}`).join("\n")}` : ""}${event.skipped?.length ? `\n\nNot looked at:\n${event.skipped.map((s) => `- ${s}`).join("\n")}` : ""}`;

/** The one comment each event leaves on the issue, so its history stays there. */
const commentOf = (event: Event, lane: Lane): string => {
  const line = (() => {
    switch (event._tag) {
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
        return lane._tag === "Tests" ? "Plan approved. Writing the tests first." : "Plan approved. Building.";
      case "TestsWritten":
        return `Tests written at ${short(event.sha)}:\n${event.files.map((f) => `- ${f}`).join("\n")}\n\nChecking that they fail before the change.`;
      case "TestsProven":
        return `The tests fail before the change, as they should. Building.\n\n<details><summary>how they fail</summary>\n\n\`\`\`\n${event.failing}\n\`\`\`\n</details>`;
      case "TestsWeak":
        return `Tests sent back: ${event.why}`;
      case "PlanChangesAsked":
        return `Plan changes asked: ${event.note}`;
      case "TaskBuilt":
        return `Task ${"task" in lane && lane.task !== null ? lane.task + 1 : "?"} built and saved on the lane. Checking and reviewing it before the next task.${event.deviations?.length ? `\n\nWhere it left the plan:\n${deviationsText(event.deviations)}` : ""}`;
      case "Built":
        return `${event.pr ? `Built: #${event.pr}.` : "Built. Checking and reviewing it on this machine; the PR opens once both pass."}${event.deviations?.length ? `\n\nWhere it left the plan:\n${deviationsText(event.deviations)}` : ""}`;
      case "Published":
        return `Checks and review passed: opened #${event.pr}.`;
      case "CaughtUp":
        return `Merged the default branch into the work (no conflicts) at ${short(event.sha)}. Checking again.`;
      case "MainConflicts":
        return `The default branch moved and conflicts with the work in:\n${event.files.map((f) => `- ${f}`).join("\n")}`;
      case "MainMoved":
        return "GitHub would not merge: the default branch moved. Catching up and checking again.";
      case "ChecksPassed":
        return `Checks passed at ${short(event.sha)}.${event.mutants?.length ? `\n\n<details><summary>${event.mutants.length} mutants no test caught (advice)</summary>\n\n${event.mutants.map((m) => `- ${m}`).join("\n")}\n</details>` : ""}`;
      case "CiFailed":
        return `GitHub's CI failed at ${short(event.sha)}.\n\n<details><summary>output</summary>\n\n\`\`\`\n${event.output}\n\`\`\`\n</details>`;
      case "ChecksFailed":
        return `Checks failed at ${short(event.sha)}.\n\n<details><summary>output</summary>\n\n\`\`\`\n${event.output}\n\`\`\`\n</details>`;
      case "ReviewPassed":
        if (event.carried) return `Review carried from ${short(event.carried)} to ${short(event.sha)}: only main moved under it, and the reviewed diff replays to exactly this head.`;
        return `Review passed at ${short(event.sha)}.${event.advice?.length ? `\n\nAdvice, not blocking (rate one with "<number> is noise" or "<number> is right"):\n${numbered(event.advice)}` : ""}${reviewTail(event)}`;
      case "ReviewFailed":
        return `Review failed at ${short(event.sha)} (rate a finding with "<number> is noise" or "<number> is right"):\n${numbered(event.findings)}${event.advice?.length ? `\n\nAdvice, not blocking:\n${numbered(event.advice, event.findings.length)}` : ""}${event.found?.length ? `\n\nNew done-when lines from findings no line covered:\n${event.found.map((f) => `- ${f}`).join("\n")}` : ""}${reviewTail(event)}`;
      case "DecisionKept":
        return "The owner keeps their decision. Going on with the review's outcome.";
      case "DecisionChanged":
        return `The owner changed a decision the review questioned: ${event.note}`;
      case "Fixed":
        return `Fix saved. Checking again.${event.summary ? `\n\n${event.summary}` : ""}${event.deviations?.length ? `\n\nWhere it left the plan:\n${deviationsText(event.deviations)}` : ""}`;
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
      case "Resumed":
        return "Resumed.";
    }
  })();
  const round = "round" in lane && lane.round > 0 ? ` (fix round ${lane.round})` : "";
  return `**çırak** · ${line}${lane._tag === "Parked" ? "\n\nNeeds you: say **resume** in your chat when it can go on." : ""}${round}`;
};

/** Keeps one event, then leaves its comment and label. GitHub failing to take those never undoes the event. */
export const move = (t: Target, kept: Kept, event: Event) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const forge = yield* Forge;
    const next = yield* store.append(t.repo, t.issue, kept, event, rulesOf(t.config));
    yield* forge.comment(t.repo, t.issue, commentOf(event, next.lane)).pipe(
      Effect.andThen(forge.setLabel(t.repo, t.issue, labelOf(next.lane), LABEL_PREFIX)),
      Effect.catch((e) => Effect.logWarning(`kept ${event._tag}, but GitHub did not take the note: ${e.why}`)),
    );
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
      let read = readOf(first.success.form);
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
        read = readOf(again.success.form);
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
    const pack = yield* tryOr(() =>
      packReview(t.root, {
        issue: { number: t.issue, title: issue.title, body: issue.body },
        change: `${lane.pr === null ? `the branch ${branchOf(t)} (no PR yet)` : `PR #${lane.pr}`}${
          lane.task === null ? "" : `, task ${lane.task + 1} of ${lane.brief.tasks.length} ("${lane.brief.tasks[lane.task]!.title}"), against that task's done-when lines only`
        }`,
        head: lane.sha,
        criteria: lane.brief.criteria.filter((c) => judgedIds(lane.brief, lane.task).includes(c.id)),
        plan: lane.brief.plan,
        deviations: lane.brief.deviations,
        decisions: decisionsOf(events),
        checks: t.config.checks.map((c) => c.name),
        mutants: lastMutants(events, lane.sha),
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
          { cwd, tools: READ_TOOLS, prompt: planPrompt(pack, lane.criteria, lane.note), form: planForm },
          (form) => eventOfPlan(form, lane.criteria, lane.note !== null, (path) => onBase(t.root, path)),
          PLAN_ASKS,
        );
  }).pipe(Effect.catch((why: string) => Effect.succeed({ _tag: "Stuck", reason: `could not ${lane._tag.toLowerCase()}: ${why}` } satisfies Event)));

/**
 * The mutation step at `sha`, as tea runs it: advice, never a gate. Answers the mutants no test caught (empty when
 * none, or nothing to mutate, or Stryker could not run: a broken run is logged, not a reason to stop the lane).
 */
const mutationAt = (t: Target, sha: string) =>
  Effect.gen(function* () {
    if (!t.config.mutation.on) return [];
    const diff = yield* tryOr(() => {
      fetchBase(t.root);
      return diffOf(t.root, sha);
    });
    const ran = mutate(t.root, sha, rangesOf(addedLines(diff), t.config.mutation.lines, t.issue), t.config);
    if (ran._tag === "Broken") return yield* Effect.fail(ran.why);
    return ran._tag === "Done" ? ran.survivors.slice(0, MAX_MUTANTS) : [];
  }).pipe(
    Effect.catch((why: string) => Effect.logWarning(`the mutation test could not run: ${why}`).pipe(Effect.as([] as ReadonlyArray<string>))),
  );

/** The mutants the checks at `sha` left, from its ChecksPassed. */
const lastMutants = (events: ReadonlyArray<Event>, sha: string): ReadonlyArray<string> => {
  const passed = events.findLast((e) => e._tag === "ChecksPassed" && e.sha === sha);
  return passed?._tag === "ChecksPassed" ? (passed.mutants ?? []) : [];
};

/** The most mutants shown: enough to see where the tests are thin, few enough to read. */
const MAX_MUTANTS = 25;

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

/** Watches GitHub's CI at `sha` until it is green or red, or the watch ends. A repo with no workflows has none. */
const watchCi = (t: Target, sha: string) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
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

/** What one code step left: the lane, or that it waits on GitHub and `next` must be run again. */
type CodeRan = Kept | { readonly waiting: string };

/** `guard`: refused once this operator no longer holds the lane; checked just before a write that leaves the machine. */
const runCode = (t: Target, kept: Kept, guard: Effect.Effect<void, StoreError, Store>): Effect.Effect<CodeRan, unknown, Store | Forge | Lean> =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const lane = kept.lane;
    if (lane._tag === "Check") {
      const closed = yield* stillOpen(t, lane.pr);
      if (closed !== null) return yield* move(t, kept, { _tag: "Stuck", reason: closed });
      const caught = yield* tryOr(() => catchUp(t.root, homeOf(t, lane.pr))).pipe(
        Effect.catch((why: string) => Effect.succeed({ _tag: "Failed", why } as const)),
      );
      switch (caught._tag) {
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
        case "Green": {
          const mutants = yield* mutationAt(t, head);
          return yield* move(t, kept, { _tag: "ChecksPassed", sha: head, ...(mutants.length ? { mutants } : {}) });
        }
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
      const judged = yield* review(t, lane, issue, kept.events);
      const base = yield* tryOr(() => testedOn(t.root, lane.sha)).pipe(Effect.orElseSucceed(() => null));
      return yield* move(t, kept, judged._tag === "ReviewPassed" && base !== null ? { ...judged, base } : judged);
    }
    if (lane._tag === "Publish") return yield* move(t, kept, yield* publish(t, kept, lane, guard));
    if (lane._tag === "ProveTests") return yield* move(t, kept, yield* proveTests(t, lane));
    if (lane._tag === "Ship") {
      const pr = yield* forge.pr(t.repo, lane.pr);
      if (pr.state === "closed") return yield* move(t, kept, { _tag: "Stuck", reason: `PR #${lane.pr} was closed` });
      if (pr.head !== lane.sha) return yield* move(t, kept, { _tag: "HeadMoved", sha: pr.head });
      const main = yield* tryOr(() => {
        fetchBase(t.root);
        return { tip: baseTip(t.root), tested: testedOn(t.root, lane.sha) };
      });
      if (main.tested !== main.tip) return yield* move(t, kept, { _tag: "MainMoved" });
      const ci = yield* watchCi(t, lane.sha);
      if (ci._tag === "Red") return yield* move(t, kept, { _tag: "CiFailed", sha: lane.sha, output: redText(t.root, t.repo, ci.failed) });
      if (ci._tag === "Pending")
        return { waiting: `GitHub's CI is still running on #${lane.pr}${ci.names.length ? `: ${ci.names.join(", ")}` : ""}` };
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
          forge.closeIssue(t.repo, t.issue).pipe(Effect.catch((e) => Effect.logWarning(`merged, but could not close the issue: ${e.why}`))),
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

/** Runs the test check at the tests' commit: it must fail, since nothing is built yet. A pass sends the tests back. */
const proveTests = (t: Target, lane: Extract<Lane, { _tag: "ProveTests" }>) =>
  Effect.gen(function* () {
    const check = testCheckOf(t.config);
    if (check === null) return { _tag: "Stuck", reason: "the repo has no test check now ([checks] tests in .cirak.toml)" } satisfies Event;
    const head = yield* tryOr(() => tipOf(t.root, homeOf(t, null)));
    if (head !== lane.sha) return { _tag: "Stuck", reason: `the lane moved to ${short(head)} after the tests at ${short(lane.sha)}` } satisfies Event;
    const ran = runCheck(t.root, lane.sha, check, t.config);
    switch (ran._tag) {
      case "Failed":
        return { _tag: "TestsProven", failing: ran.output } satisfies Event;
      case "Passed":
        return {
          _tag: "TestsWeak",
          why: `${check.name} already passes with the new tests, before any build: they do not test the change (or it is already done). Write tests that fail until the plan is built.`,
        } satisfies Event;
      case "Broken":
        return { _tag: "Stuck", reason: `could not run ${check.name}: ${ran.why}` } satisfies Event;
    }
  }).pipe(Effect.catch((why: string) => Effect.succeed({ _tag: "Stuck", reason: `could not prove the tests: ${why}` } satisfies Event)));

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
                  .openPr(t.repo, { title: issue.title, head: home.branch, base: into, body: prBodyOf({ summary, deviations: lane.brief.deviations }, t.issue, lastMutants(kept.events, lane.sha)) })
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

/** The test writer runs on the builder's settings: it reads the plan as closely. */
const stepModel: Record<AgentLane["_tag"], AgentStep> = {
  Tests: "build",
  Build: "build",
  Fix: "fix",
};

const answer = (t: Target, kept: Kept) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const lane = kept.lane;
    const at = kept.events.length;
    switch (lane._tag) {
      case "Tests":
      case "Build":
      case "Fix": {
        const info = yield* forge.issue(t.repo, t.issue);
        const model = t.config.agents[stepModel[lane._tag]];
        return {
          mover: "agent",
          step: lane._tag,
          at,
          target: targetOf(model.model),
          backup: targetOf(model.backup),
          brief: briefOf(lane, t.repo, t.issue, info, t.config),
          ...followUpOf(lane, t.repo, t.issue, t.config),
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
      case "Parked":
        return { mover: "person", step: lane._tag, at, ask: `Stopped: ${lane.reason}`, say: ["resume"] } satisfies Next;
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
      case "ProveTests":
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
    if (!holds(lease, id, fence, Date.now()))
      return yield* refuse(`this operator no longer holds issue #${t.issue}'s lane: ${lease?.holder ? `operator ${lease.holder.slice(0, 8)} took it over` : "its lease ran out"}. Stop here.`);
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
    const fence = operator === null ? null : yield* claim(t, operator, false);
    const renewing =
      operator === null
        ? null
        : yield* Effect.forkChild(Effect.forever(Effect.sleep(CODE_TTL / 3).pipe(Effect.andThen(claim(t, operator, false)))));
    const guard = operator === null || fence === null ? Effect.void : stillHolds(t, operator, fence);
    let kept = yield* store.read(t.repo, t.issue, rulesOf(t.config));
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
    return yield* answer(t, kept);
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

/** The lane's branch on origin: Publish pushes the reviewed work here, and opens the PR from it. */
export const branchOf = (t: Target): string => `${t.config.prefix}cirak-${t.issue}`;

/** Saves the copy's HEAD on the lane. Refused for a copy that is not the project's own worktree: its commits are elsewhere. */
const saveFrom = (t: Target, at: string, pr: number | null) =>
  Effect.gen(function* () {
    const head = yield* gitOr(() => headOf(at));
    if (!(yield* gitOr(() => inProject(t.root, head))))
      return yield* refuse(`your copy's commit ${short(head)} is not in the project's git: work in the copy \`cirak workspace\` gives`);
    yield* gitOr(() => saveLane(t.root, homeOf(t, pr), head));
  });

/**
 * A builder is done: code saves its copy's commits on the lane, on this machine. After a split plan's last task, or a
 * plan built as one, it keeps Built with the report's summary, for the PR that Publish opens once checks and review
 * pass; after an earlier task it keeps TaskBuilt, and the next task's builder starts from the lane. `at` is the
 * builder's copy.
 */
export const built = (t: Target, at: string, report: Report) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const forge = yield* Forge;
    const kept = yield* store.read(t.repo, t.issue, rulesOf(t.config));
    const lane = kept.lane;
    if (lane._tag !== "Build") return yield* refuse(`the lane is at ${lane._tag}, not Build`);
    const dirty = yield* gitOr(() => uncommitted(at));
    if (dirty.length > 0) return yield* refuse(`commit your changes first:\n${dirty.join("\n")}`);
    const tests = lane.brief.tests;
    if (lane.task === 0 && tests._tag !== "Proven") {
      if ((yield* gitOr(() => aheadOfBase(at))) === 0) return yield* refuse("nothing is committed on top of the default branch");
    } else {
      const tip = yield* gitOr(() => tipOf(t.root, homeOf(t, null)));
      const what = lane.task === 0 ? "the tests' commit" : "the last task's commits";
      if (!(yield* gitOr(() => contains(at, tip)))) return yield* refuse(`your copy does not have ${what} (${short(tip)}): start from \`cirak workspace\``);
      if ((yield* gitOr(() => headOf(at))) === tip) return yield* refuse(`nothing is committed on top of ${what}`);
    }
    if (tests._tag === "Proven") {
      const changed = yield* gitOr(() => changedSince(at, tests.sha, tests.files));
      const silent = silentTestChanges(changed, [...lane.brief.deviations, ...report.deviations]);
      if (silent.length)
        return yield* refuse(
          `you changed the tests written first: ${silent.join(", ")}. Undo that, or, if it is truly needed, add a deviation that names each file and says why.`,
        );
    }
    yield* saveFrom(t, at, null);
    const deviations = report.deviations.length ? { deviations: report.deviations } : {};
    if (lane.task < buildsOf(lane.brief) - 1) return (yield* move(t, kept, { _tag: "TaskBuilt", ...deviations })).lane;
    return (yield* move(t, kept, { _tag: "Built", summary: report.summary, ...deviations })).lane;
  });

/** The test writer is done: code saves its commit on the lane and keeps TestsWritten. Refused for a commit that changes anything but tests. */
export const tested = (t: Target, at: string) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const kept = yield* store.read(t.repo, t.issue, rulesOf(t.config));
    const lane = kept.lane;
    if (lane._tag !== "Tests") return yield* refuse(`the lane is at ${lane._tag}, not Tests`);
    const dirty = yield* gitOr(() => uncommitted(at));
    if (dirty.length > 0) return yield* refuse(`commit your changes first:\n${dirty.join("\n")}`);
    if ((yield* gitOr(() => aheadOfBase(at))) === 0) return yield* refuse("nothing is committed on top of the default branch");
    const head = yield* gitOr(() => headOf(at));
    if (!(yield* gitOr(() => inProject(t.root, head))))
      return yield* refuse(`your copy's commit ${short(head)} is not in the project's git: work in the copy \`cirak workspace\` gives`);
    const files = yield* gitOr(() => changedFiles(t.root, head));
    const other = files.filter((f) => !isTestPath(f));
    if (other.length) return yield* refuse(`a test writer changes only test files, and this changes: ${other.join(", ")}. Undo those, then again.`);
    const [first, ...rest] = files;
    if (first === undefined) return yield* refuse("the commit changes no file");
    yield* saveFrom(t, at, null);
    return (yield* move(t, kept, { _tag: "TestsWritten", sha: head, files: [first, ...rest] })).lane;
  });

/** The fixer is done: code saves its copy on the lane (and pushes it, once the PR is open) and keeps Fixed. Refused if the copy is behind the lane. */
export const fixed = (t: Target, at: string, report: Report) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const kept = yield* store.read(t.repo, t.issue, rulesOf(t.config));
    const lane = kept.lane;
    if (lane._tag !== "Fix") return yield* refuse(`the lane is at ${lane._tag}, not Fix`);
    const dirty = yield* gitOr(() => uncommitted(at));
    if (dirty.length > 0) return yield* refuse(`commit your changes first:\n${dirty.join("\n")}`);
    const tip = yield* gitOr(() => tipOf(t.root, homeOf(t, lane.pr)));
    const head = yield* gitOr(() => headOf(at));
    if (head === tip) return yield* refuse("nothing new is committed on top of the lane");
    if (!(yield* gitOr(() => contains(at, tip))))
      return yield* refuse(
        `your copy does not have the lane's head ${short(tip)}: run \`git rebase ${laneRef(t.issue)}\`, then again`,
      );
    if (lane.problem.from === "main" && !(yield* gitOr(() => hasFetchedMain(at))))
      return yield* refuse("the default branch is not merged in yet: run `git merge refs/cirak/base`, resolve, commit, then again");
    yield* saveFrom(t, at, lane.pr);
    return (yield* move(t, kept, { _tag: "Fixed", summary: report.summary, ...(report.deviations.length ? { deviations: report.deviations } : {}) })).lane;
  });

/**
 * The owner's rating of finding `finding` (from 1) of the lane's last review: "fix" or "noise". A done-when row that was
 * not met is not a rule's finding, and is not rated.
 */
export const rate = (t: Target, finding: number, as: RatingWord) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const kept = yield* store.read(t.repo, t.issue, rulesOf(t.config));
    const at = kept.events.findLastIndex((e) => e._tag === "ReviewFailed" || (e._tag === "ReviewPassed" && (e.advice?.length ?? 0) > 0));
    const review = kept.events[at];
    if (!review) return yield* refuse(`issue #${t.issue} has no review finding to rate`);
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

/** What a person says. `approve` is the plan's or the merge's, whichever the lane waits on. */
export const say = (t: Target, words: "approve" | "resume" | "recheck" | { readonly changes: string } | { readonly answer: string }) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const kept = yield* store.read(t.repo, t.issue, rulesOf(t.config));
    const event: Event | null =
      words === "resume"
        ? { _tag: "Resumed" }
        : words === "recheck"
          ? { _tag: "Resumed", recheck: true }
          : words === "approve"
            ? kept.lane._tag === "AwaitShipOk"
              ? { _tag: "ShipApproved" }
              : kept.lane._tag === "AwaitDecision"
                ? { _tag: "DecisionKept" }
                : { _tag: "PlanApproved" }
            : "answer" in words
              ? { _tag: "Answered", answer: words.answer }
              : kept.lane._tag === "AwaitDecision"
                ? { _tag: "DecisionChanged", note: words.changes }
                : { _tag: "PlanChangesAsked", note: words.changes };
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
      Tests: a.build.model,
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
