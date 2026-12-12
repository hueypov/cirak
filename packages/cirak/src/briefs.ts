/**
 * The prompt each agent step gets: short, and only what that step needs. Every brief ends by telling the agent the one
 * `cirak record` line that finishes its step, so the agent records its own result and the operator only relays.
 */
import type { Config } from "./config.ts";
import type { IssueInfo, Repo } from "./forge.ts";
import { repoText } from "./forge.ts";
import type { Lane } from "./lane.ts";

export type AgentLane = Extract<Lane, { _tag: "Triage" | "Plan" | "Build" | "Review" | "Fix" }>;

const list = (lines: ReadonlyArray<string>) => lines.map((line) => `- ${line}`).join("\n");

const COMMON = `Rules:
- Read AGENTS.md (and CLAUDE.md) at the repo root first. Find decisions, glossary and patterns with \`cat .kalfa/kalfa.toml\` (or \`cirak init --facts\`, field \`records\`); read the ones your change touches.
- Do only this step. If you cannot finish it, record Stuck with one line saying why, and stop.
- Report in two lines at most. The record line is what counts.`;

const record = (repo: Repo, issue: number, step: string, events: ReadonlyArray<string>) =>
  `Finish with exactly one of:\n${events
    .map((e) => `  cirak record --repo ${repoText(repo)} --issue ${issue} --step ${step} --event '${e}'`)
    .join("\n")}`;

const STUCK = '{"_tag":"Stuck","reason":"<one line>"}';

export const briefOf = (lane: AgentLane, repo: Repo, issue: number, info: IssueInfo, config: Config): string => {
  const head = `You are one step of çırak's lane for ${info.url}\nIssue: ${info.title}\n`;
  const r = (events: ReadonlyArray<string>) => record(repo, issue, lane._tag, [...events, STUCK]);
  const branch = `${config.prefix}cirak-${issue}`;

  switch (lane._tag) {
    case "Triage":
      return `${head}
Step: TRIAGE. Read the issue (\`gh issue view ${issue} --repo ${repoText(repo)}\`) and just enough code to judge it. Change nothing.
Decide if it is real, clear, and one PR's worth. If yes, write 1–6 "done when" lines a reviewer can check against a diff.
If it is a duplicate, already done, or not something to build, say why.

${COMMON}

${r(['{"_tag":"Triaged","doneWhen":["<checkable line>", "..."]}', '{"_tag":"NotActionable","reason":"<one line>"}'])}`;

    case "Plan":
      return `${head}
Step: PLAN. Change nothing. Write a plan for one PR, at most 40 lines of Markdown: the files to change and how, the tests to add or change, and the risks. Keep to what "done when" needs.
Done when:
${list(lane.doneWhen)}
${lane.note ? `\nThe owner asked for changes to the last plan: ${lane.note}\n` : ""}
${COMMON}

${r(['{"_tag":"Planned","plan":"<the plan, as one JSON string>"}'])}`;

    case "Build":
      return `${head}
Step: BUILD. You are in your own worktree. Create branch \`${branch}\` from the default branch, implement the plan, and make the checks pass:
${list(config.checks.map((c) => `\`${c.run.join(" ")}\``))}
Commit, push, and open one PR with \`gh pr create\`. Its body says what changed and has the line \`Closes #${issue}\`.
Done when:
${list(lane.brief.doneWhen)}
Plan:
${lane.brief.plan}

${COMMON}

${r(['{"_tag":"Built","pr":<the PR number>}'])}`;

    case "Fix": {
      const problem =
        lane.problem.from === "checks"
          ? `The checks failed:\n\`\`\`\n${lane.problem.output}\n\`\`\``
          : `The review asked for these fixes:\n${list(lane.problem.findings)}`;
      return `${head}
Step: FIX, round ${lane.round} of ${config.rounds}. You are in your own worktree. Check out PR #${lane.pr} (\`gh pr checkout ${lane.pr}\`), fix the problem below at its root, make the checks pass, commit, and push to the same branch.
${problem}
Done when:
${list(lane.brief.doneWhen)}

${COMMON}

${r(['{"_tag":"Fixed"}'])}`;
    }

    case "Review":
      return `${head}
Step: REVIEW. Read-only: change no file, push nothing, and never approve on GitHub. Judge PR #${lane.pr} at commit ${lane.sha} (\`gh pr diff ${lane.pr}\`, \`git show ${lane.sha}\`) against "done when", the plan, and the repo's own rules. The checks already passed.
Fail it only for something that must change before merge. Each finding is one line: \`path:line — what is wrong — why it matters\`.
Done when:
${list(lane.brief.doneWhen)}
Plan:
${lane.brief.plan}

${COMMON}

${r([`{"_tag":"ReviewPassed","sha":"${lane.sha}"}`, `{"_tag":"ReviewFailed","sha":"${lane.sha}","findings":["<finding>", "..."]}`])}`;
  }
};
