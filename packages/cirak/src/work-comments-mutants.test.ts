import { describe, expect, it } from "vitest";
import { briefOf } from "./briefs.ts";
import { type Config, defaults } from "./config.ts";
import { criteriaOf } from "./criteria.ts";
import { isRuleOf } from "./exam.ts";
import { eventOfPlan } from "./intake.ts";
import { commentOf } from "./work.ts";

type Ev = Parameters<typeof commentOf>[0];
type Ln = Parameters<typeof commentOf>[1];
const closed = { _tag: "Closed", reason: "x" } as unknown as Ln;
const sha = "a".repeat(40);

describe("comments with nothing left of the plan or the review", () => {
  it("a review that passed with no advice, disputes, skips or gaps says only that it passed", () => {
    const event = { _tag: "ReviewPassed", sha, judged: [{ id: "c1", version: 1 }] } as unknown as Ev;
    expect(commentOf(event, closed)).toBe("**çırak** · Review passed at aaaaaaa.");
  });

  it("a build with no deviations or notes says nothing of where it left the plan", () => {
    const event = { _tag: "Built", summary: "did it" } as unknown as Ev;
    expect(commentOf(event, closed)).toBe("**çırak** · Built. Checking and reviewing it on this machine; the PR opens once both pass.");
  });

  it("a task built names the task by its number, counted from one", () => {
    const event = { _tag: "TaskBuilt" } as unknown as Ev;
    const lane = { _tag: "Check", task: 1 } as unknown as Ln;
    expect(commentOf(event, lane)).toBe("**çırak** · Task 2 built and saved on the lane. Checking and reviewing it before the next task.");
  });
});

describe("the plan form's jobs", () => {
  it("refuses a job whose result is only spaces", () => {
    const criteria = criteriaOf(["E160B stays a letter", "tests cover it"]);
    const on = new Set(["App/Models.swift", "README.md"]);
    const good = {
      plan: "- change Models.swift\n- add a test",
      files: [{ path: "./App/Models.swift", new: false }, { path: "Tests/ModelsTests.swift", new: true }],
      covers: [{ criterion: "c1", by: "the regex in Models.swift" }, { criterion: "c2", by: "ModelsTests" }],
      properties: [{ when: "E160B is read", result: "it parses as a code", why: "else additives read as words", behavior: "new", code: [] }],
      noTestsWhy: null,
      api: null,
      exam: [],
      doneWhen: criteria.map((c) => ({ id: c.id, text: c.text })),
      tasks: [{ title: "All of it", criteria: ["c1", "c2"], files: ["App/Models.swift", "Tests/ModelsTests.swift"] }],
      jobs: [{ title: "Read a label", when: "a user scans a jar", result: "   ", fixture: "fixtures/jar.txt" }],
    };
    const answer = eventOfPlan(good, criteria, false, { exists: (p: string) => on.has(p), isRule: isRuleOf([]) });
    expect("refused" in answer ? answer.refused : "").toContain("Job 1 needs title, when, result and fixture, each said.");
  });
});

describe("build brief's properties slot", () => {
  it("says None. when the plan has no properties", () => {
    const repo = { owner: "o", name: "r" };
    const brief = { criteria: criteriaOf(["it works"]), plan: "do it", tasks: [], deviations: [], properties: [], api: null, tests: null };
    const same: Config = {
      ...defaults,
      agents: { ...defaults.agents, build: { ...defaults.agents.build, model: "claude:claude-opus-5-5" }, fix: { ...defaults.agents.fix, model: "claude:claude-opus-5-5" } },
    };
    const info = { title: "Names", body: "Some words", url: "https://github.com/o/r/issues/3", open: true };
    const text = briefOf({ _tag: "Build", brief, task: 0 }, repo, 3, info, same, []);
    expect(text).toContain("Checks a tool runs:\n\nNone.\n\nThings a reviewer reads:");
  });
});
