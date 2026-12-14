import { describe, expect, it } from "vitest";
import { briefOf, followUpOf } from "./briefs.ts";
import { type Config, defaults } from "./config.ts";
import { criteriaOf } from "./criteria.ts";
import { findingProperties } from "./testwriter.ts";

const repo = { owner: "o", name: "r" };
const brief = { criteria: criteriaOf(["it works"]), plan: "do it", tasks: [], deviations: [], properties: [], api: null, tests: null };
const fix = { _tag: "Fix", brief, pr: 7, round: 1, opens: [], task: null, problem: { from: "review", findings: ["a.ts:1 — x — y"] } } as const;
const same: Config = {
  ...defaults,
  agents: { ...defaults.agents, build: { ...defaults.agents.build, model: "claude:claude-opus-5-5" }, fix: { ...defaults.agents.fix, model: "claude:claude-opus-5-5" } },
};
const info = { title: "Names", body: "Some words", url: "https://github.com/o/r/issues/3", open: true };

describe("build brief, as the mutants found it", () => {
  it("fences the plan's properties as json", () => {
    const text = briefOf({ _tag: "Build", brief: { ...brief, properties: findingProperties(["x"]) }, task: 0 }, repo, 3, info, same, []);
    expect(text).toContain("Checks a tool runs:\n\n```json\n[");
  });

  it("names the test command with its words split by spaces", () => {
    const config: Config = { ...same, tests: { ...same.tests, run: ["pnpm", "test"] } };
    const text = briefOf({ _tag: "Build", brief, task: 0 }, repo, 3, info, config, []);
    expect(text).toContain("Run the tests near your change with `pnpm test` as you go.");
  });

  it("names no lane branch: the copy is detached", () => {
    const config: Config = { ...same, prefix: "hp/" };
    const text = briefOf({ _tag: "Build", brief, task: 0 }, repo, 3, info, config, []);
    expect(text).toContain("Your working folder is a detached copy of the repository: no branch is checked out.");
    expect(text).not.toContain("hp/cirak-3");
  });

  it("names no PR in a follow-up fix before the PR is open", () => {
    const message = followUpOf({ ...fix, pr: null }, repo, 3, same, []).followUp!.message;
    expect(message).toContain("Step: FIX, round 1 of 2, from your build.");
  });

  it("names the PR in a fix once it is open", () => {
    const text = briefOf(fix, repo, 3, info, same, []);
    expect(text).toContain("Your copy is at the lane's head (PR #7). Fix the problem");
  });

  it("offers a fixer only the Stuck record line", () => {
    const text = briefOf(fix, repo, 3, info, same, []);
    expect(text).toContain(`If you cannot finish, instead: Finish with exactly one of:\n  cirak record --repo o/r --issue 3 --step Fix --event '{"_tag":"Stuck"`);
    expect(text).not.toContain("Stryker");
  });

  it("tells a fix of failed checks to fix it at its root", () => {
    const text = briefOf({ ...fix, problem: { from: "checks", output: "boom" } as const }, repo, 3, info, same, []);
    expect(text).toContain("Fix it at its root. Change only what fixing it needs.");
  });

  it("offers a follow-up fix the Stuck record line", () => {
    const message = followUpOf(fix, repo, 3, same, []).followUp!.message;
    expect(message).toContain(`Finish with exactly one of:\n  cirak record --repo o/r --issue 3 --step Fix --event '{"_tag":"Stuck"`);
  });
});
