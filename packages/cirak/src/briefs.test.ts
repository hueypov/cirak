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

describe("followUpOf", () => {
  it("sends a fix into the builder's chat when both run on the same model", () => {
    const { followUp } = followUpOf(fix, repo, 3, same, []);
    expect(followUp?.chatOf).toBe("Build");
    expect(followUp?.message).toContain("a.ts:1 — x — y");
    expect(followUp?.message).toContain("cirak fixed --repo o/r --issue 3");
  });

  it("starts a new child when the models differ, or the step is not a fix", () => {
    const differ: Config = { ...same, agents: { ...same.agents, fix: { ...same.agents.fix, model: "codex:gpt-6-luna" } } };
    expect(followUpOf(fix, repo, 3, differ, [])).toEqual({});
    expect(followUpOf({ _tag: "Build", brief, task: 0 }, repo, 3, same, [])).toEqual({});
  });
});

describe("briefOf", () => {
  const info = { title: "Names", body: "", url: "https://github.com/o/r/issues/3", open: true };
  const tasks = [
    { title: "Model", criteria: ["c1"], files: ["a.ts"] },
    { title: "Screen", criteria: ["c2"], files: ["b.ts"] },
  ];
  const split = { criteria: criteriaOf(["one", "two"]), plan: "plan", tasks, deviations: [], properties: [], api: null, tests: null };

  it("gives a whole plan to one builder", () => {
    const text = briefOf({ _tag: "Build", brief, task: 0 }, repo, 3, info, same, []);
    expect(text).toContain("Step: BUILD. Your copy is at the default branch's tip. Implement the plan.");
    expect(text).not.toContain("task");
  });

  it("gives each task of a split plan its own builder, building on the last", () => {
    const first = briefOf({ _tag: "Build", brief: split, task: 0 }, repo, 3, info, same, []);
    expect(first).toContain('Build task 1 only: "Model"');
    expect(first).toContain("starts the next task from them");
    const second = briefOf({ _tag: "Build", brief: split, task: 1 }, repo, 3, info, same, []);
    expect(second).toContain("tasks 1–1 built and committed");
    expect(second).toContain("This is the last task");
  });

  it("tells a fixer how to take a moved default branch in", () => {
    const text = briefOf({ ...fix, problem: { from: "main", files: ["a.ts"] } }, repo, 3, info, same, []);
    expect(text).toContain("git merge refs/cirak/base");
    expect(text).toContain("- a.ts");
  });
});
