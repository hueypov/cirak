import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { type PlanForm, planTextOf } from "./intake.ts";
import { commentOf } from "./work.ts";

type Ev = Parameters<typeof commentOf>[0];
type Ln = Parameters<typeof commentOf>[1];
const closed = { _tag: "Closed", reason: "x" } as unknown as Ln;
const sha = "a".repeat(40);

describe("a review's comment ends with what was left unclear", () => {
  it("a passed review lists each gap, one per line, and leaves out the decisions it questions", () => {
    const event = {
      _tag: "ReviewPassed",
      sha,
      judged: [{ id: "c1", version: 1 }],
      disputes: ["the lean on names", "the split into two tasks"],
      gaps: ["the notes say nothing on logs", "no glossary"],
    } as unknown as Ev;
    expect(commentOf(event, closed)).toBe(
      "**çırak** · Review passed at aaaaaaa." +
        "\n\nLeft unclear to the reviewer:\n- the notes say nothing on logs\n- no glossary",
    );
  });
});

describe("planTextOf's gaps, more than one", () => {
  it("puts each gap on its own line", () => {
    const form: PlanForm = { plan: "Do it.", files: [], covers: [], properties: [], noTestsWhy: null, api: null, exam: [], doneWhen: [], tasks: [], gaps: ["first gap", "second gap"] };
    const text = planTextOf(form, criteriaOf(["a works"]));
    expect(text.endsWith("**Gaps** the planner found\n\n- first gap\n- second gap")).toBe(true);
  });
});
