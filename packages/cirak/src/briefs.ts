/**
 * The prompt each agent step gets: short, and only what that step needs. Every brief ends by telling the agent the one
 * `cirak record` line that finishes its step, so the agent records its own result and the operator only relays.
 */
import type { Config } from "./config.ts";
import type { IssueInfo, Repo } from "./forge.ts";
import { repoText } from "./forge.ts";
import type { Lane } from "./lane.ts";

export type AgentLane = Extract<Lane, { _tag: "Build" | "Fix" }>;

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

const STUCK = '{"_tag":"Stuck","reason":"<one line>"}';

export const briefOf = (lane: AgentLane, repo: Repo, issue: number, info: IssueInfo, config: Config): string => {
  const head = `You are one step of çırak's lane for ${info.url}\nIssue: ${info.title}\n\nFirst run \`cirak workspace --repo ${repoText(repo)} --issue ${issue} --step ${lane._tag}\` and \`cd\` into the folder it prints. It is your own fresh copy of the repo.\n`;
  const r = (events: ReadonlyArray<string>) => record(repo, issue, lane._tag, [...events, STUCK]);

  switch (lane._tag) {
    case "Build":
      return `${head}
Step: BUILD. Your copy is at the default branch's tip. Implement the plan, make the checks pass, and commit:
${list(config.checks.map((c) => `\`${c.run.join(" ")}\``))}
Do not push and do not open a PR: code does both. When it is committed, write 3–8 lines on what changed and why to a file outside the repo (for example \`/tmp/cirak-${issue}-summary.md\`), and run
  \`cirak built --repo ${repoText(repo)} --issue ${issue} --summary-file <that file>\`
It pushes your commits and opens the PR. If it refuses, do what it says and run it again.
Done when:
${list(lane.brief.doneWhen)}
Plan:
${lane.brief.plan}

${COMMON}

If you cannot finish, instead: ${r([])}`;

    case "Fix":
      return `${head}
Step: FIX, round ${lane.round} of ${config.rounds}. Your copy is at PR #${lane.pr}'s head. Fix the problem below at its root, make the checks pass, and commit. Do not push: run \`cirak fixed --repo ${repoText(repo)} --issue ${issue}\`, which pushes to the PR. If it refuses, do what it says and run it again.
${problemOf(lane)}
Done when:
${list(lane.brief.doneWhen)}

${COMMON}

If you cannot finish, instead: ${r([])}`;

  }
};

type FixLane = Extract<Lane, { _tag: "Fix" }>;

const problemOf = (lane: FixLane) =>
  lane.problem.from === "checks"
    ? `The checks failed:\n\`\`\`\n${lane.problem.output}\n\`\`\``
    : `The review asked for these fixes:\n${list(lane.problem.findings)}`;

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
      message: `Step: FIX, round ${lane.round} of ${config.rounds}, on PR #${lane.pr}, from your build. Go back to the folder you built in (\`cd\` into it). Fix the problem below at its root, make the checks pass, and commit. Do not push: run \`cirak fixed --repo ${repoText(repo)} --issue ${issue}\`, which pushes to the PR. If it refuses, do what it says and run it again.
${problemOf(lane)}

The same rules as before. If you cannot finish, instead: ${record(repo, issue, "Fix", [STUCK])}`,
    },
  };
};
