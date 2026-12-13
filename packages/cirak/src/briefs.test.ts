import { describe, expect, it } from "vitest";
import { followUpOf } from "./briefs.ts";
import { type Config, defaults } from "./config.ts";

const repo = { owner: "o", name: "r" };
const brief = { doneWhen: ["it works"], plan: "do it" };
const fix = { _tag: "Fix", brief, pr: 7, round: 1, problem: { from: "review", findings: ["a.ts:1 — x — y"] } } as const;
const same: Config = {
  ...defaults,
  agents: { ...defaults.agents, build: { ...defaults.agents.build, model: "claude:claude-opus-5-5" }, fix: { ...defaults.agents.fix, model: "claude:claude-opus-5-5" } },
};

describe("followUpOf", () => {
  it("sends a fix into the builder's chat when both run on the same model", () => {
    const { followUp } = followUpOf(fix, repo, 3, same);
    expect(followUp?.chatOf).toBe("Build");
    expect(followUp?.message).toContain("a.ts:1 — x — y");
    expect(followUp?.message).toContain('--step Fix --event \'{"_tag":"Fixed"}\'');
  });

  it("starts a new child when the models differ, or the step is not a fix", () => {
    const differ: Config = { ...same, agents: { ...same.agents, fix: { ...same.agents.fix, model: "codex:gpt-6-luna" } } };
    expect(followUpOf(fix, repo, 3, differ)).toEqual({});
    expect(followUpOf({ _tag: "Review", brief, pr: 7, round: 1, sha: "abc" }, repo, 3, same)).toEqual({});
  });
});
