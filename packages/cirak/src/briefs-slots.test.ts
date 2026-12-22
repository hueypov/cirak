import { describe, expect, it } from "vitest";
import { briefOf, followUpOf } from "./briefs.ts";
import { type Config, defaults } from "./config.ts";
import { criteriaOf } from "./criteria.ts";

const repo = { owner: "o", name: "r" };
const brief = { criteria: criteriaOf(["it works"]), plan: "do it", tasks: [], deviations: [], properties: [], api: null, tests: null };
const fix = { _tag: "Fix", brief, pr: 7, round: 1, opens: [], task: null, problem: { from: "review", findings: ["a.ts:1 — x — y"] } } as const;
const same: Config = {
  ...defaults,
  agents: { ...defaults.agents, build: { ...defaults.agents.build, model: "claude:claude-opus-5-5" }, fix: { ...defaults.agents.fix, model: "claude:claude-opus-5-5" } },
};
const info = { title: "Names", body: "Some words", url: "https://github.com/o/r/issues/3", open: true };

describe("build brief slots", () => {
  it("names the ticket by number and title in a build", () => {
    const text = briefOf({ _tag: "Build", brief, task: 0 }, repo, 3, info, same, []);
    expect(text).toContain("You build one ticket: #3 Names, build round 1.");
  });

  it("names the ticket by number, and counts the fix as the next round, in a follow-up", () => {
    const message = followUpOf(fix, repo, 3, same, []).followUp!.message;
    expect(message).toContain("You build one ticket: #3, build round 2.");
  });

  it("starts a follow-up fix with its round and PR", () => {
    const message = followUpOf(fix, repo, 3, same, []).followUp!.message;
    expect(message).toContain("Step: FIX, round 1 of 1, on PR #7, from your build.");
  });

  it("fences the issue's body as markdown", () => {
    const text = briefOf({ _tag: "Build", brief, task: 0 }, repo, 3, info, same, []);
    expect(text).toContain("# The ticket\n\n```markdown\nSome words\n```");
  });

  it("says (no body) for an issue without one", () => {
    const text = briefOf({ _tag: "Build", brief, task: 0 }, repo, 3, { ...info, body: "" }, same, []);
    expect(text).toContain("# The ticket\n\n```markdown\n(no body)\n```");
  });

  it("fences the plan's interface as ts", () => {
    const text = briefOf({ _tag: "Build", brief: { ...brief, api: "export const f = 1;" }, task: 0 }, repo, 3, info, same, []);
    expect(text).toContain("Names the tests expect:\n\n```ts\nexport const f = 1;\n```");
  });

  it("says None. for no tests, no pointers and nothing left open, and still names çırak's exam paths", () => {
    const text = briefOf({ _tag: "Build", brief, task: 0 }, repo, 3, info, same, []);
    expect(text).toContain("Someone else wrote these tests, and your code must pass them:\n\nNone.");
    expect(text).toContain("These paths are the exam:\n\n- AGENTS.md");
    expect(text).toContain("Where to start:\n\nNone.");
    expect(text).toContain("# What the last review left open\n\nNone.");
  });

  it("names the repo's tests when no test command is set", () => {
    const text = briefOf({ _tag: "Build", brief, task: 0 }, repo, 3, info, same, []);
    expect(text).toContain("Run the tests near your change with `the repo's tests` as you go.");
  });

  it("does not speak of a next task when the plan is one build", () => {
    const text = briefOf({ _tag: "Build", brief, task: 0 }, repo, 3, info, same, []);
    expect(text).toContain("code saves your commits, and opens the PR once checks and review pass.");
  });

  it("offers a builder only the Stuck record line", () => {
    const text = briefOf({ _tag: "Build", brief, task: 0 }, repo, 3, info, same, []);
    expect(text).toContain(`Finish with exactly one of:\n  cirak record --repo o/r --issue 3 --step Build --event '{"_tag":"Stuck"`);
  });

  it("names no PR for a fix before the PR is open", () => {
    const text = briefOf({ ...fix, pr: null }, repo, 3, info, same, []);
    expect(text).toContain("Step: FIX, round 1 of 1. Your copy is at the lane's head. Fix the problem");
  });
});
