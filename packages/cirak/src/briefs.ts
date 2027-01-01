/**
 * The prompt each agent step gets: short, and only what that step needs. Every brief ends by telling the agent the one
 * `cirak record` line that finishes its step, so the agent records its own result and the operator only relays.
 */
import type { Config } from "./config.ts";
import type { IssueInfo, Repo } from "./forge.ts";
import { repoText } from "./forge.ts";
import { listOf } from "./criteria.ts";
import { pointersWords } from "./guides.ts";
import { apiOf, buildsOf, type Brief, heldPaths, judgedIds, type Lane, type Problem } from "./lane.ts";
import { EXAM_PATHS } from "./exam.ts";
import { REPORT_SHAPE } from "./report.ts";
import { type Base, baseName, MAIN, mergeRefOf } from "./local.ts";
import { fillBrief, loadBrief } from "./prompts.ts";
import { ownerWords, type Ticket, type Decision, fenced, withComments } from "./review.ts";

// Rendering a brief needs the lines, but never allocates an id.
type PromptLane<Tag extends "Build" | "Fix"> = Omit<Extract<Lane, { _tag: Tag }>, "brief"> & {
  readonly brief: Omit<Brief, "nextCriterionId">;
};
export type AgentLane = BuildLane | FixLane;

const list = (lines: ReadonlyArray<string>) => lines.map((line) => `- ${line}`).join("\n");


const record = (repo: Repo, issue: number, step: string, events: ReadonlyArray<string>) =>
  `Finish with exactly one of:\n${events
    .map((e) => `  cirak record --repo ${repoText(repo)} --issue ${issue} --step ${step} --event '${e}'`)
    .join("\n")}`;

const DEVIATIONS = `A deviation is anything you did that the plan did not say: a file it did not name, a different approach, a step you skipped, a test you could not write. List every one, with why; the reviewer reads them first. None: an empty list.`;

/** What a builder or fixer does when code refuses its result. On a taken issue it stops: a Stuck would park a lane that should stay at its step. */
const REFUSED =
  "If it refuses, do what it says and run it again. One exception: if the refusal says the issue now belongs to someone else, stop. Do not run it again, record nothing (no Stuck either), and end your turn.";

/** What a fixer does once its fix is committed: report, then hand it to code. */
const fixedLine = (repo: Repo, issue: number) =>
  `Do not push. When it is committed, write a report file outside the repo (for example \`/tmp/cirak-${issue}-fix.json\`):
  ${REPORT_SHAPE}
The summary is what you fixed; deviations are where the fix left the plan (often none). Then run
  \`cirak fixed --repo ${repoText(repo)} --issue ${issue} --report-file <that file>\`
which saves it on the lane (and pushes it, once the PR is open). ${REFUSED}`;

type BuildLane = PromptLane<"Build">;

/** What a builder or fixer of a small issue is told: the tests are its own to write. */
const OWN_TESTS =
  "This issue is small, so no test writer runs. Write the few tests the change needs yourself, with the plan's properties as the list: each must fail without your change. The reviewer judges them.";

/** What each builder of a lane that continues existing work writes itself: no test writer runs on the plan there. */
const MISSING_TESTS =
  "Write the tests that are missing for what you build yourself, with the plan's properties as the list: each `new` one must fail without its change. The reviewer judges them.";

/** What a change to the test writer's files does (work.ts, `touchedIn`). */
const KEEP_TESTS = "Do not change them: a change to one stops the lane for the owner, whether or not a deviation names it.";

/**
 * What of the plan a round works on: one task's names, Properties and done-when lines, or the whole plan's when `task` is
 * null. A plan from before issue #191 has one list of names for all tasks, and an older one has Properties with no task
 * number: code cannot split those, so they are given whole, and `sharedApi` and `sharedProperties` say so. Pure.
 */
const partOf = ({ brief, task }: AgentLane) => {
  const mine = task === null ? undefined : brief.tasks[task];
  if (task === null || mine === undefined)
    return { task: null, api: brief.api, sharedApi: false, properties: brief.properties, sharedProperties: false, criteria: brief.criteria };
  const sharedApi = brief.api !== null && apiOf(brief.tasks) === null;
  const ids = judgedIds(brief, task);
  return {
    task: { ...mine, n: task + 1 },
    api: sharedApi ? brief.api : (mine.api ?? null),
    sharedApi,
    properties: brief.properties.filter((p) => p.task === undefined || p.task === task + 1),
    sharedProperties: brief.properties.some((p) => p.task === undefined),
    criteria: brief.criteria.filter((c) => ids.includes(c.id)),
  };
};

/** A task by its title, with its done-when lines and files. */
const taskText = (task: Brief["tasks"][number]): string =>
  `"${task.title}" (done-when ${task.criteria.join(", ") || "none"}; files: ${task.files.join(", ") || "none"})`;

/** Why a task has two numbers in one brief, and both, for each task a cut gave a new one. Empty when there is none. */
const cutNumbers = (lane: AgentLane): string => {
  const moved = lane.brief.tasks.flatMap((t, i) => (t.planned === undefined ? [] : [`"${t.title}" is task ${i + 1} now and task ${t.planned} in the plan's text`]));
  return moved.length
    ? `\n\nThe owner cut part of the plan, so the tasks left were numbered again. The plan's text keeps the old numbers, and the rest of this brief uses the new ones: ${moved.join("; ")}.`
    : "";
};

/**
 * Which task of a split plan a round is on, what is built, and what comes later: the same words for a builder and a fixer.
 * When a cut left one task, only that task: one is no split.
 */
const taskWords = (lane: AgentLane, lead: string): string => {
  const { task } = partOf(lane);
  if (task === null) return "";
  const { tasks } = lane.brief;
  if (tasks.length === 1) return `The owner cut the plan's other tasks. ${lead} the one that is left: ${taskText(task)}.`;
  const later = tasks.slice(task.n);
  const earlier = task.n === 1 ? "" : ` Your copy has tasks 1–${task.n - 1} built and committed by earlier builders; build on them.`;
  const tests = later.some((t) => t.held) ? " The tests of later tasks come with those tasks, so do not look for them here." : "";
  const after = later.length ? ` Later tasks come later, each with its own builder: do not build any of them now.${tests}` : "";
  return `The plan is split into ${tasks.length} tasks, each built by its own builder. ${lead} task ${task.n} only: ${taskText(task)}.${earlier}${after}`;
};

/** What a fixer is told of a split plan: its task, or that every task is built; and the numbers a cut changed. Empty for a plan built as one. */
const fixScope = (lane: FixLane): string => {
  const [first, ...rest] = lane.brief.tasks;
  if (first === undefined) return "";
  const whole = rest.length
    ? "All tasks of the plan are built, so this round is on the whole change: every task still in the plan."
    : `The owner cut the plan's other tasks. The one that is left is built, so this round is on the whole change: ${taskText(first)}.`;
  const scope = lane.task === null ? whole : `${taskWords(lane, "This round is on")} ${namesWords(lane, "Build these names as written:")}`.trimEnd();
  return `\n\n${scope}${cutNumbers(lane)}`;
};

/** The names to build, after `lead`. A split plan has them once, in their own section, so the start only points there. Empty when none. */
const namesWords = (lane: AgentLane, lead: string): string => {
  const { task, api, sharedApi } = partOf(lane);
  if (api === null) return "";
  if (task === null) return `${lead}\n\`\`\`ts\n${api}\n\`\`\`\n`;
  return sharedApi ? 'The names are under "Names the tests expect": read there which of them to build.' : 'The names this task adds are under "Names the tests expect": build them as written.';
};

/** A section's data, after the line that says it is the whole plan's, when code could not pick out the task's own. */
const shared = (is: boolean, line: string, data: string): string => (is ? `${line}\n\n${data}` : data);

/** The paths no test to pass is at, yet where a change stops the lane, each with why. Empty when there are none. */
const keptPaths = (lane: AgentLane): string => {
  const lines = heldPaths(lane.brief.tasks).map(({ path, n, title }) =>
    lane.task !== null && n > lane.task + 1
      ? `${path}: kept for the test of task ${n} ("${title}"), which comes with that task.`
      : `${path}: another file was there when task ${n} got its tests, so the test writer's own test is not at this path. Leave the file there as it is.`,
  );
  return lines.length ? `\n\nThese paths are kept too. They are not tests to make pass, but adding, changing or deleting a file there stops the lane for the owner:\n\n${list(lines)}` : "";
};

/**
 * The tests a builder must make pass, written first by the test writer, and the names they import. Empty when none. In a
 * split plan only the tests of its task and the ones before are on the lane (`taskWords` says so of the others). On a
 * lane that continues existing work, the test writer's files there (`written`) come from an earlier task's rounds.
 */
const testsOf = (lane: BuildLane, written: ReadonlyArray<string>) => {
  const tests = lane.brief.tests;
  if (lane.brief.small) return `${OWN_TESTS}\n`;
  if (lane.brief.continues) {
    const before = written.length
      ? `The lane continues existing work, and has tests from the test writer, written in earlier rounds (${written.join(", ")}). ${KEEP_TESTS}`
      : "No test writer ran before this build, because the lane continues existing work.";
    return `${before} ${MISSING_TESTS}\n${namesWords(lane, "Build these names as written:")}`;
  }
  const api = namesWords(lane, "The tests import these names; build them as written:");
  if (tests === null) return api;
  if (lane.brief.properties.some((p) => p.task !== undefined)) {
    const kept = lane.brief.tasks[lane.task]?.held;
    const beside = kept
      ? `\nAnother file is already where the test writer put these tests of your task, so they are not on the lane:\n${list(
          kept.files.map((path) => `${path}: leave the file there as it is. Print the test with \`git show ${kept.from}:${path}\`, add it unchanged in a new test file in the same folder, with the same kind of name so the test command runs it, and make it pass.`),
        )}\n\`cirak built\` refuses the task until that exact text is in your commit.`
      : "";
    return `Tests come first: the lane has the test writer's tests for this task and the ones before it (${tests.files.join(", ") || "none"}). The ones that fail now are yours to make pass. ${KEEP_TESTS}${beside}\n${api}`;
  }
  return `Tests come first: the lane starts with the test writer's commit (${tests.files.join(", ")}), one test per property of the plan. The new ones fail now; make them pass. ${KEEP_TESTS}\n${api}`;
};

/**
 * Where the first builder of a lane that continues starts, and the merge it does first: an old conflict found later would
 * use up a fix round (work.ts, `built`).
 */
const continuedStart = (branch: string, base: Base) =>
  `Your copy has the commits of \`${branch}\`: unmerged work on this issue from another lane, which this lane continues. Nothing has checked or reviewed it here, so read it before you build on it, and fix what is wrong in it. First run \`git merge ${base.ref}\`, code's copy of ${baseName(base)}. Resolve any conflicts, keeping what both sides meant, and commit the merge on its own. \`cirak built\` refuses your work without it. If nothing is left to build after that, commit nothing more and report: the owner is asked.`;

/** Where the builder's copy starts, and what of the plan it builds. */
const taskOf = (lane: BuildLane, written: ReadonlyArray<string>, base: Base) => {
  const count = buildsOf(lane.brief);
  const start = lane.brief.continues ? continuedStart(lane.brief.continues.branch, base) : lane.brief.tests !== null ? `Your copy is at the tests' commit, on top of ${baseName(base)}.` : `Your copy is at ${baseName(base)}'s tip.`;
  if (count === 1) return `${start} Implement the plan. ${testsOf(lane, written)}`;
  const last = lane.task === count - 1 ? " This is the last task: your report's summary is the PR's, so cover the whole change." : "";
  return `${lane.task === 0 ? `${start} ` : ""}${taskWords(lane, "Build")}${last}${cutNumbers(lane)}\n${testsOf(lane, written)}`;
};

const STUCK = '{"_tag":"Stuck","reason":"<one line>"}';

/** A list of lines, or "None.", as tea's `listed`. */
const listed = (lines: ReadonlyArray<string>) => (lines.length ? list(lines) : "None.");

/**
 * build.md filled for one Build or Fix lane. tea program.ts:1372 tells the build step summary, properties, tests,
 * interface, pointers, exam, checks, quick and decided; ticket, round and open come from `buildToTheEnd`'s ask
 * (program.ts:1385). tea's branch slot is left out: çırak's copy is detached (build.md says why). `start` and `finish` are çırak's own lines.
 */
const buildBrief = (
  lane: AgentLane,
  issue: number,
  info: Ticket | null,
  config: Config,
  start: string,
  finish: string,
  decisions: ReadonlyArray<Decision>,
  written: ReadonlyArray<string>,
  base: Base,
): string => {
  // Every file a change to which stops the lane, from any round, so no agent changes one nobody told it about.
  const tests = [...new Set([...(lane.brief.tests?.files ?? []), ...written])];
  const part = partOf(lane);
  return fillBrief(loadBrief("build"), {
    start,
    // tea: at.url, the ticket. çırak names it by number and title.
    ticket: info === null ? `#${issue}` : `#${issue} ${info.title}`,
    body: withComments(fenced(info?.body || "(no body)", "markdown"), info ?? undefined),
    // tea counts build rounds: the build is round 1, and each fix one more.
    round: String(lane._tag === "Build" ? 1 : lane.round + 1),
    // tea: the plan's summary. çırak's plan is one Markdown text.
    summary: lane.brief.plan,
    // tea: the Properties as fenced JSON.
    properties: part.properties.length
      ? shared(part.sharedProperties, "Some of these name no task, so they are the whole plan's: meet only the ones this task needs.", fenced(JSON.stringify(part.properties, null, 1), "json"))
      : "None.",
    criteria: part.task !== null && part.criteria.length === 0 ? "None." : listOf(part.criteria),
    // tea: listed(carry.exam), the test writer's files, of every round.
    // On a small çırak issue no one else wrote any, nor before the first review of a lane that continues existing work.
    tests: lane.brief.small ? "None: this issue is small, so you write its tests." : lane.brief.continues && tests.length === 0 ? "None: you write the tests that are missing." : listed(tests),
    // tea: the plan's interface fenced as ts, else "None.".
    interface:
      part.api === null ? "None." : shared(part.sharedApi, "These are the whole plan's names, for all its tasks. Build only the names this task needs, as written.", fenced(part.api, "ts")),
    // tea: listed(pointers.map((p) => `${p.at}: ${p.why}`)) (program.ts:1377).
    pointers: pointersWords(lane.brief.pointers ?? []),
    // çırak's data differs: to tea's test files it adds its own exam paths and the repo's `[exam] paths` (exam.ts
    // EXAM_PATHS), which judge the work too, so a change to them waits on the owner's yes. The owner decided on
    // 2026-12-14 ("build and review form fields, and the exam slot") that this slot may go past tea this way.
    // In a split plan, the paths held for a task come after it, each with why (issue #191).
    // tea: listed(carry.exam), the test writer's and mutants' files (program.ts:1378).
    exam: `${listed([...new Set([...tests, ...EXAM_PATHS, ...config.exam])])}${keptPaths(lane)}`,
    // tea: listed(settings.build.checks).
    checks: listed(config.checks.map((c) => `\`${c.run.join(" ")}\``)),
    // tea: the mutation step's test command. çırak's is `tests.run`.
    quick: config.tests.run === null ? "the repo's tests" : config.tests.run.join(" "),
    // tea: carry.open, what the last review left open. çırak's Fix lane carries its problem.
    open: lane._tag === "Fix" ? `${problemOf(lane.problem, base)}${lane.cut ? CUT : ""}` : "None.",
    how_to_close: lane._tag === "Fix" ? closeOf(lane.problem) : "Nothing is open on the first build.",
    // tea: decidedWords(carry).
    decided: ownerWords(info ?? undefined, decisions),
    finish,
  });
};

/**
 * `decisions`: what the owner decided before the plan (review.ts decisionsOf). `written`: the test writer's files that are
 * on the lane (work.ts writtenHere). `base`: the branch the lane builds on.
 */
export const briefOf = (
  lane: AgentLane,
  repo: Repo,
  issue: number,
  info: IssueInfo,
  config: Config,
  decisions: ReadonlyArray<Decision>,
  written: ReadonlyArray<string> = [],
  base: Base = MAIN,
): string => {
  const head = `You are one step of çırak's lane for ${info.url}\nIssue: ${info.title}\n\nFirst run \`cirak workspace --repo ${repoText(repo)} --issue ${issue} --step ${lane._tag}\` once, on its own, before any other command. Then \`cd\` into the folder it prints. It is your own fresh copy of the repo.`;
  const r = (events: ReadonlyArray<string>) => record(repo, issue, lane._tag, [...events, STUCK]);

  switch (lane._tag) {
    case "Build":
      return buildBrief(
        lane,
        issue,
        info,
        config,
        `${head}\n\nStep: BUILD. ${taskOf(lane, written, base)}`,
        `Make the checks pass, and commit. Do not push and do not open a PR: code saves your commits${buildsOf(lane.brief) > 1 ? ", starts the next task from them" : ""}, and opens the PR once checks and review pass. When it is committed, write a report file outside the repo (for example \`/tmp/cirak-${issue}-build.json\`):
  ${REPORT_SHAPE}
${DEVIATIONS}
Then run
  \`cirak built --repo ${repoText(repo)} --issue ${issue} --report-file <that file>\`
It saves your commits on the lane. ${REFUSED}

If you cannot finish, instead: ${r([])}`,
        decisions,
        written,
        base,
      );

    case "Fix":
      return buildBrief(
        lane,
        issue,
        info,
        config,
        `${head}\n\nStep: FIX, round ${lane.round} of ${config.rounds}. Your copy is at the lane's head${lane.pr === null ? "" : ` (PR #${lane.pr})`}. Fix the problem under "What the last review left open" at its root, make the checks pass, and commit.${ownTests(lane)}${fixScope(lane)}`,
        `${fixedLine(repo, issue)}\n\nIf you cannot finish, instead: ${r([])}`,
        decisions,
        written,
        base,
      );
  }
};

/**
 * How to close what is open. Only a review's findings are a reviewer's claims, to reproduce first and dispute if they
 * do not hold: this is tea's line (tea build.md:66). The report's `disputed` lines become notes (report.ts), which
 * reach the reviewer. Failed checks, CI and a merge conflict are facts code saw, so they are fixed at their root. After a
 * send-back, what the stopped round was fixing decides.
 */
const closeOf = (problem: Problem): string => {
  if (problem.from === "owner" && problem.last !== null) return closeOf(problem.last);
  if (problem.from !== "review") return "Fix it at its root. Change only what fixing it needs.";
  const named = problem.ids?.some((id) => id !== null) ? " When your report names a finding, use its id." : "";
  return `Each of these is a claim. Reproduce it first, because a reviewer can be wrong. If it does not hold, say so under \`disputed\`, with what you ran to see that, and leave that code alone. Close the rest. Change only what closing them needs.${named}`;
};

type FixLane = PromptLane<"Fix">;

const ownTests = (lane: FixLane) => (lane.brief.small ? ` ${OWN_TESTS}` : "");

/** For the rounds `cirak fixed` takes with no new commit (work.ts, `fixed`). */
const NOTHING_LEFT = "If nothing is left to fix, commit nothing, and report as below.";

const CUT =
  `\n\nThe owner cut the scope since: the last owner decision says what is out, and the done-when list is what is left. Leave what was cut alone. ${NOTHING_LEFT}`;

const problemOf = (problem: Problem, base: Base): string => {
  switch (problem.from) {
    case "checks":
      return `The checks failed:\n\`\`\`\n${problem.output}\n\`\`\``;
    case "ci":
      return `GitHub's CI failed on the PR (the checks on this machine passed, so look for what differs there: OS, versions, env, secrets). The failed jobs, with the end of each log:\n\`\`\`\n${problem.output}\n\`\`\`\nFix the cause in the code. Do not change the workflow to hide it.`;
    case "review":
      return `The review asked for these fixes:\n${list(problem.findings.map((text, i) => (problem.ids?.[i] ? `${problem.ids[i]}: ${text}` : text)))}${
        problem.tests
          ? `\n\nThe test writer wrote a test for them first, on the lane (${problem.tests.files.join(", ")}): they fail now. Make them pass. ${KEEP_TESTS}`
          : ""
      }`;
    case "main":
      return `${baseName(base, "The default branch")} moved, and merging it into the work conflicts in:\n${list(problem.files)}\nRun \`git merge ${mergeRefOf(base)}\`: code's copy of ${baseName(base)}, as fetched when it found the conflict. Resolve only the conflicts: keep what both sides meant, change nothing else. Make the checks pass, and commit the merge.`;
    case "owner":
      return `The last round changed files the test writer wrote, and the owner sent that back. Code put these back as they were before that round:\n${list(problem.files)}\n\nThe owner's note:\n\n> ${problem.note.replace(/\n/g, "\n> ")}\n\nThe rest of that round's work is in your copy. Make the checks pass with those files as they are now.${
        problem.last === null ? "" : `\n\nThis is what that round was fixing. Its work may have closed some of it; close the rest:\n\n${problemOf(problem.last, base)}`
      }\n\n${NOTHING_LEFT}`;
  }
};

/**
 * A fix sent into the builder's own chat: it already knows the code and its folder. Only
 * when fix and build run on the same model, since a chat keeps one model and its cache is that model's. Never after a
 * send-back: that folder still holds the changed tests, not the ones code put back.
 */
export const followUpOf = (
  lane: AgentLane,
  repo: Repo,
  issue: number,
  config: Config,
  decisions: ReadonlyArray<Decision>,
  ticket?: Ticket,
  written: ReadonlyArray<string> = [],
  base: Base = MAIN,
): { readonly followUp?: { readonly chatOf: "Build"; readonly message: string } } => {
  if (lane._tag !== "Fix" || lane.problem.from === "owner" || config.agents.fix.model !== config.agents.build.model) return {};
  // tea tells build.md again each round (program.ts:1372), so the follow-up is the whole brief, in the build's chat.
  const start = `Step: FIX, round ${lane.round} of ${config.rounds}${lane.pr === null ? "" : `, on PR #${lane.pr}`}, from your build. Go back to the folder you built in (\`cd\` into it). Fix the problem under "What the last review left open" at its root, make the checks pass, and commit.${ownTests(lane)}${fixScope(lane)}`;
  return {
    followUp: {
      chatOf: "Build",
      message: buildBrief(lane, issue, ticket ?? null, config, start, `${fixedLine(repo, issue)}\n\nIf you cannot finish, instead: ${record(repo, issue, "Fix", [STUCK])}`, decisions, written, base),
    },
  };
};
