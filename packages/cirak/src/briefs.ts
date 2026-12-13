/**
 * The prompt each agent step gets: short, and only what that step needs. Every brief ends by telling the agent the one
 * `cirak record` line that finishes its step, so the agent records its own result and the operator only relays.
 */
import { type Config, testCheckOf } from "./config.ts";
import type { IssueInfo, Repo } from "./forge.ts";
import { repoText } from "./forge.ts";
import { listOf } from "./criteria.ts";
import { buildsOf, type Lane } from "./lane.ts";
import { REPORT_SHAPE } from "./report.ts";

export type AgentLane = Extract<Lane, { _tag: "Tests" | "Build" | "Fix" }>;

const list = (lines: ReadonlyArray<string>) => lines.map((line) => `- ${line}`).join("\n");

const COMMON = `Rules:
- Work only in the folder \`cirak workspace\` printed for you (see the top). Never in any other checkout.
- Read AGENTS.md (and CLAUDE.md) at the repo root first. Find decisions, glossary and patterns with \`cat .kalfa/kalfa.toml\` (or \`cirak init --facts\`, field \`records\`); read the ones your change touches.
- Do only this step. If you cannot finish it, record Stuck with one line saying why, and stop.
- Report in two lines at most. The record line is what counts.`;

const record = (repo: Repo, issue: number, step: string, events: ReadonlyArray<string>) =>
  `Finish with exactly one of:\n${events
    .map((e) => `  cirak record --repo ${repoText(repo)} --issue ${issue} --step ${step} --event '${e}'`)
    .join("\n")}`;

const DEVIATIONS = `A deviation is anything you did that the plan did not say: a file it did not name, a different approach, a step you skipped, a test you could not write. List every one, with why; the reviewer reads them first. None: an empty list.`;

/** What a fixer does once its fix is committed: report, then hand it to code. */
const fixedLine = (repo: Repo, issue: number) =>
  `Do not push. When it is committed, write a report file outside the repo (for example \`/tmp/cirak-${issue}-fix.json\`):
  ${REPORT_SHAPE}
The summary is what you fixed; deviations are where the fix left the plan (often none). Then run
  \`cirak fixed --repo ${repoText(repo)} --issue ${issue} --report-file <that file>\`
which saves it on the lane (and pushes it, once the PR is open). If it refuses, do what it says and run it again.`;

type BuildLane = Extract<Lane, { _tag: "Build" }>;

/** The tests a builder must make pass: written first, and failing now. Empty when the plan has none. */
const testsOf = (lane: BuildLane) => {
  const tests = lane.brief.tests;
  if (tests._tag !== "Proven") return "";
  return `Tests come first: the lane starts with a commit that adds tests which fail now (${tests.files.join(", ")}). Make them pass. Do not change them; if you truly must, list each changed test file in deviations with why, or code refuses your build.\n`;
};

/** Where the builder's copy starts, and what of the plan it builds. */
const taskOf = (lane: BuildLane) => {
  const count = buildsOf(lane.brief);
  const start = lane.brief.tests._tag === "Proven" ? "Your copy is at the tests' commit, on top of the default branch." : "Your copy is at the default branch's tip.";
  if (count === 1) return `${start} Implement the plan. ${testsOf(lane)}`;
  const task = lane.brief.tasks[lane.task]!;
  const at =
    lane.task === 0
      ? start
      : `Your copy has tasks 1–${lane.task} built and committed by earlier builders; build on them.`;
  const last = lane.task === count - 1 ? " This is the last task: your report's summary is the PR's, so cover the whole change." : "";
  return `The plan is split into ${count} tasks, each built by its own builder. ${at} Build task ${lane.task + 1} only: "${task.title}" (done-when ${task.criteria.join(", ") || "none"}; files: ${task.files.join(", ") || "none"}). Leave later tasks to their builders.${last}\n${testsOf(lane)}`;
};

const STUCK = '{"_tag":"Stuck","reason":"<one line>"}';

export const briefOf = (lane: AgentLane, repo: Repo, issue: number, info: IssueInfo, config: Config): string => {
  const head = `You are one step of çırak's lane for ${info.url}\nIssue: ${info.title}\n\nFirst run \`cirak workspace --repo ${repoText(repo)} --issue ${issue} --step ${lane._tag}\` and \`cd\` into the folder it prints. It is your own fresh copy of the repo.\n`;
  const r = (events: ReadonlyArray<string>) => record(repo, issue, lane._tag, [...events, STUCK]);

  switch (lane._tag) {
    case "Tests": {
      const what = lane.brief.tests._tag === "None" ? [] : lane.brief.tests.what;
      const check = testCheckOf(config);
      return `${head}
Step: TESTS, before any build. Write the tests below, and commit them. Change only test files: code refuses any other. Each test must fail now, since the change is not built yet, and pass once the plan is built. Code then runs the test check${check ? ` (\`${check.run.join(" ")}\`)` : ""} at your commit and sends the tests back if they already pass.
${lane.note ? `Your last tests were sent back: ${lane.note}\n` : ""}Tests to write:
${list(what)}
Done when (what the change must do):
${listOf(lane.brief.criteria)}
Plan (for you to read; do not build it):
${lane.brief.plan}

Do not push. When the tests are committed, run
  \`cirak tested --repo ${repoText(repo)} --issue ${issue}\`
It saves your commit on the lane. If it refuses, do what it says and run it again.

${COMMON}

If you cannot finish, instead: ${r([])}`;
    }
    case "Build":
      return `${head}
Step: BUILD. ${taskOf(lane)}Make the checks pass, and commit:
${list(config.checks.map((c) => `\`${c.run.join(" ")}\``))}
Do not push and do not open a PR: code saves your commits${buildsOf(lane.brief) > 1 ? ", starts the next task from them" : ""}, and opens the PR once checks and review pass. When it is committed, write a report file outside the repo (for example \`/tmp/cirak-${issue}-build.json\`):
  ${REPORT_SHAPE}
${DEVIATIONS}
Then run
  \`cirak built --repo ${repoText(repo)} --issue ${issue} --report-file <that file>\`
It saves your commits on the lane. If it refuses, do what it says and run it again.
Done when:
${listOf(lane.brief.criteria)}
Plan:
${lane.brief.plan}

${COMMON}

If you cannot finish, instead: ${r([])}`;

    case "Fix":
      return `${head}
Step: FIX, round ${lane.round} of ${config.rounds}. Your copy is at the lane's head${lane.pr === null ? "" : ` (PR #${lane.pr})`}. Do not push: code does. Fix the problem below at its root, make the checks pass, and commit. ${fixedLine(repo, issue)}
${problemOf(lane)}
Done when:
${listOf(lane.brief.criteria)}

${COMMON}

If you cannot finish, instead: ${r([])}`;

  }
};

type FixLane = Extract<Lane, { _tag: "Fix" }>;

const problemOf = (lane: FixLane) => {
  const problem = lane.problem;
  switch (problem.from) {
    case "checks":
      return `The checks failed:\n\`\`\`\n${problem.output}\n\`\`\``;
    case "mutation":
      return `The checks pass, but code changed the new lines in small ways (mutants), and no test noticed these:\n${list(problem.survivors)}\nAdd or sharpen tests so each of these would fail. Change only test files: code refuses a fix that changes source. A mutant that truly changes nothing (an equivalent one) may stay; say which and why in deviations.`;
    case "ci":
      return `GitHub's CI failed on the PR (the checks on this machine passed, so look for what differs there: OS, versions, env, secrets). The failed jobs, with the end of each log:\n\`\`\`\n${problem.output}\n\`\`\`\nFix the cause in the code. Do not change the workflow to hide it.`;
    case "review":
      return `The review asked for these fixes:\n${list(problem.findings)}`;
    case "main":
      return `The default branch moved, and merging it into the work conflicts in:\n${list(problem.files)}\nRun \`git merge refs/cirak/base\`: code's copy of the default branch, as fetched when it found the conflict. Resolve only the conflicts: keep what both sides meant, change nothing else. Make the checks pass, and commit the merge.`;
  }
};

/**
 * A fix sent into the builder's own chat: it already knows the code and its folder. Only
 * when fix and build run on the same model, since a chat keeps one model and its cache is that model's.
 */
export const followUpOf = (
  lane: AgentLane,
  repo: Repo,
  issue: number,
  config: Config,
): { readonly followUp?: { readonly chatOf: "Build"; readonly message: string } } => {
  if (lane._tag !== "Fix" || config.agents.fix.model !== config.agents.build.model) return {};
  return {
    followUp: {
      chatOf: "Build",
      message: `Step: FIX, round ${lane.round} of ${config.rounds}${lane.pr === null ? "" : `, on PR #${lane.pr}`}, from your build. Go back to the folder you built in (\`cd\` into it). Fix the problem below at its root, make the checks pass, and commit. ${fixedLine(repo, issue)}
${problemOf(lane)}

The same rules as before. If you cannot finish, instead: ${record(repo, issue, "Fix", [STUCK])}`,
    },
  };
};
