import { describe, expect, it } from "vitest";
import { briefOf, followUpOf } from "./briefs.ts";
import { type Config, defaults } from "./config.ts";
import { criteriaOf } from "./criteria.ts";

const repo = { owner: "o", name: "r" };
const brief = { criteria: criteriaOf(["it works"]), plan: "do it", tasks: [], deviations: [], properties: [], api: null, tests: null };
const fix = { _tag: "Fix", brief, pr: 7, round: 1, opens: [], task: null, problem: { from: "review", findings: ["a.ts:1 — x — y"] } } as const;
const info = { title: "Names", body: "", url: "https://github.com/o/r/issues/3", open: true };
const same: Config = {
  ...defaults,
  agents: { ...defaults.agents, build: { ...defaults.agents.build, model: "claude:claude-opus-5-5" }, fix: { ...defaults.agents.fix, model: "claude:claude-opus-5-5" } },
};

describe("briefOf keeps the lane's own lines", () => {
  it("holds the workspace line, the built or fixed command, and the Stuck record line", () => {
    const build = briefOf({ _tag: "Build", brief, task: 0 }, repo, 3, info, same, []);
    expect(build).toContain("cirak workspace --repo o/r --issue 3 --step Build");
    expect(build).toContain("cirak built --repo o/r --issue 3 --report-file");
    expect(build).toContain(`cirak record --repo o/r --issue 3 --step Build --event '{"_tag":"Stuck"`);

    const fixed = briefOf(fix, repo, 3, info, same, []);
    expect(fixed).toContain("cirak workspace --repo o/r --issue 3 --step Fix");
    expect(fixed).toContain("cirak fixed --repo o/r --issue 3 --report-file");
    expect(fixed).toContain(`cirak record --repo o/r --issue 3 --step Fix --event '{"_tag":"Stuck"`);
  });
});

describe("followUpOf sends nothing across models", () => {
  it("returns no follow-up for a fix on another model, or for a build", () => {
    const differ: Config = { ...same, agents: { ...same.agents, fix: { ...same.agents.fix, model: "codex:gpt-6-luna" } } };
    expect(followUpOf(fix, repo, 3, differ, [])).toEqual({});
    expect(followUpOf({ _tag: "Build", brief, task: 0 }, repo, 3, same, [])).toEqual({});
  });
});
