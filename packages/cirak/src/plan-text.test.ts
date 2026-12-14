import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { type PlanForm, planTextOf } from "./intake.ts";

const form: PlanForm = {
  plan: "Do it.",
  files: [],
  covers: [],
  properties: [],
  noTestsWhy: null,
  api: null,
  exam: [],
  doneWhen: [],
  tasks: [],
};

const question = { ask: "Pick?", options: ["one", "two"], lean: "one", why: "cheap", cost: null, sure: null, doubt: null };

describe("planTextOf", () => {
  it("puts each done-when line's cover on its own line", () => {
    const text = planTextOf(
      { ...form, covers: [{ criterion: "c1", by: "part A" }, { criterion: "c2", by: "part B" }] },
      criteriaOf(["a works", "b works"]),
    );
    expect(text).toContain("- `c1 v1` a works — part A\n- `c2 v1` b works — part B");
  });

  it("leaves out a question whose ask is only spaces", () => {
    const text = planTextOf({ ...form, questions: [{ ...question, ask: "   " }] }, criteriaOf(["a works"]));
    expect(text).not.toContain("Open questions");
    expect(text).not.toContain("Lean:");
    expect(text).toBe("Do it.\n\n**Covers**\n\n- `c1 v1` a works — ");
  });

  it("trims each option of an open question", () => {
    const text = planTextOf({ ...form, questions: [{ ...question, options: ["  one  ", "two "] }] }, criteriaOf(["a works"]));
    expect(text).toContain("- Pick? Options: one; two. Lean: one. Why: cheap");
  });

  it("trims an open question's lean", () => {
    const text = planTextOf({ ...form, questions: [{ ...question, lean: "  one  " }] }, criteriaOf(["a works"]));
    expect(text).toContain(" Lean: one. Why: cheap");
  });

  it("trims an open question's cost", () => {
    const text = planTextOf({ ...form, questions: [{ ...question, cost: "  pricey  " }] }, criteriaOf(["a works"]));
    expect(text).toMatch(/Why: cheap Cost: pricey$/);
  });
});
