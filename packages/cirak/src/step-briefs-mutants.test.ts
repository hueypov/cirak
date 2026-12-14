import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { isRuleOf } from "./exam.ts";
import { eventOfPlan, type PlanForm, planTextOf } from "./intake.ts";
import { reportOf } from "./report.ts";
import { verdictOf } from "./review.ts";
import { saidLines, saidOf } from "./testwriter.ts";
import { commentOf } from "./work.ts";

const on = new Set(["App/Models.swift", "README.md"]);
const exists = (path: string) => on.has(path);
const criteria = criteriaOf(["E160B stays a letter", "tests cover it"]);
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
};
const problems = (form: object) => {
  const answer = eventOfPlan(form, criteria, false, { exists, isRule: isRuleOf([]) });
  return "refused" in answer ? answer.refused : "";
};

const form: PlanForm = { plan: "Do it.", files: [], covers: [], properties: [], noTestsWhy: null, api: null, exam: [], doneWhen: [], tasks: [] };
const question = { ask: "Pick?", options: ["one", "two"], lean: "one", why: "cheap", cost: null, sure: null, doubt: null };

describe("the plan form's pointers", () => {
  it("refuses a pointer whose why is only spaces", () => {
    expect(problems({ ...good, pointers: [{ at: "App/Models.swift", why: "   " }] })).toContain("Pointer 1 needs at and why, each said.");
  });
});

describe("planTextOf's open questions", () => {
  it("says nothing of options when a question has none", () => {
    const text = planTextOf({ ...form, questions: [{ ...question, options: [] }] }, criteriaOf(["a works"]));
    expect(text.endsWith("\n- Pick? Lean: one. Why: cheap")).toBe(true);
  });

  it("trims an open question's ask", () => {
    const text = planTextOf({ ...form, questions: [{ ...question, ask: "  Pick?  " }] }, criteriaOf(["a works"]));
    expect(text).toContain("\n- Pick? Options: one; two. Lean: one.");
  });

  it("trims an open question's why", () => {
    const text = planTextOf({ ...form, questions: [{ ...question, why: "  cheap  " }] }, criteriaOf(["a works"]));
    expect(text.endsWith(" Why: cheap")).toBe(true);
  });
});

describe("verdictOf on a sheet with no gaps", () => {
  it("passes with no gaps on the event", () => {
    const sha = "a".repeat(40);
    const event = verdictOf(
      { rows: [{ id: "c1", grade: "pass", where: [], says: "seen" }], findings: [], skipped: [] },
      sha,
      { criteria: criteriaOf(["a works"]), decisions: [] },
    );
    expect(event).toEqual({ _tag: "ReviewPassed", sha, judged: [{ id: "c1", version: 1 }] });
  });
});

describe("a review's comment", () => {
  it("lists each thing not looked at as a bullet", () => {
    const closed = { _tag: "Closed", reason: "x" } as const;
    const event = { _tag: "ReviewPassed", sha: "a".repeat(40), judged: [{ id: "c1", version: 1 }], skipped: ["the iPad layout — no simulator", "the watch app — no device"] } as unknown as Parameters<typeof commentOf>[0];
    const text = commentOf(event, closed);
    expect(text).toContain("Not looked at:\n- the iPad layout — no simulator\n- the watch app — no device");
  });
});

describe("reportOf's ran lines", () => {
  it("puts each check the builder ran on its own line", () => {
    const answer = reportOf(JSON.stringify({ summary: "did it", deviations: [], ran: ["npm test: passed", "npm run lint: passed"] }));
    expect(answer).toEqual({
      report: { summary: "did it\n\nChecks the builder ran:\n- npm test: passed\n- npm run lint: passed", deviations: [], notes: [] },
    });
  });
});

describe("the test writer's said lines", () => {
  it("saidLines of nothing is no lines", () => {
    expect(saidLines(undefined)).toEqual([]);
  });

  it("saidOf puts each plant on its own line", () => {
    expect(saidOf({ plants: ["plant one", "plant two"], gaps: [] })).toBe("\n\nPlants:\n- plant one\n- plant two");
  });
});
