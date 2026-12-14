import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { isRuleOf } from "./exam.ts";
import { eventOfPlan, type PlanForm, planTextOf } from "./intake.ts";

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
const plan = (form: object) => eventOfPlan(form, criteria, false, { exists, isRule: isRuleOf([]) });
const problems = (form: object) => {
  const answer = plan(form);
  return "refused" in answer ? answer.refused : "";
};
const job = { title: "Read a label", when: "a user scans a jar", result: "each additive shows as a code", fixture: "fixtures/jar.txt" };

describe("the plan form's pointers and jobs, as the mutants found them", () => {
  it("refuses a pointer whose at is only spaces", () => {
    expect(problems({ ...good, pointers: [{ at: "   ", why: "the parser lives there" }] })).toContain("Pointer 1 needs at and why, each said.");
  });

  it("refuses a job whose title is only spaces, though its when and result are said", () => {
    expect(problems({ ...good, jobs: [{ ...job, title: "  " }] })).toContain("Job 1 needs title, when, result and fixture, each said.");
  });

  it("refuses a job whose fixture is only spaces", () => {
    expect(problems({ ...good, jobs: [{ ...job, fixture: "  " }] })).toContain("Job 1 needs title, when, result and fixture, each said.");
  });

  it("takes a job with every field said, and keeps it trimmed in the Planned event", () => {
    const answer = plan({ ...good, jobs: [{ title: " Read a label ", when: " a user scans a jar ", result: " each additive shows as a code ", fixture: " fixtures/jar.txt " }] });
    expect(answer).toHaveProperty("event._tag", "Planned");
    const jobs = "event" in answer && answer.event._tag === "Planned" ? (answer.event as { jobs?: unknown }).jobs : undefined;
    expect(jobs).toEqual([job]);
  });
});

describe("planTextOf's gaps", () => {
  it("trims each gap", () => {
    const form: PlanForm = { plan: "Do it.", files: [], covers: [], properties: [], noTestsWhy: null, api: null, exam: [], doneWhen: [], tasks: [], gaps: ["  the notes say nothing  "] };
    const text = planTextOf(form, criteriaOf(["a works"]));
    expect(text.endsWith("**Gaps** the planner found\n\n- the notes say nothing")).toBe(true);
  });
});
