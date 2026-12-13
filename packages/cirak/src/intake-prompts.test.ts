import { describe, expect, it } from "vitest";
import { barText } from "./bar.ts";
import { criteriaOf } from "./criteria.ts";
import { type IntakePack, planPrompt, triagePrompt } from "./intake.ts";

const pack: IntakePack = { issue: { number: 9, title: "Title", body: "Body text" }, rules: [], paths: [], morePaths: 0, others: [] };

describe("triagePrompt slots", () => {
  it("says (none) when there are no other issues", () => {
    expect(triagePrompt(pack)).toContain("## The repo's other issues\n\n(none)");
  });

  it("lists each other issue on its own line", () => {
    const text = triagePrompt({ ...pack, others: [{ number: 1, title: "A", open: true }, { number: 2, title: "B", open: false }] });
    expect(text).toContain("#1 (open) A\n#2 (closed) B");
  });

  it("separates the owner's answers by a blank line", () => {
    const text = triagePrompt(pack, [{ question: "q1", answer: "a1" }, { question: "q2", answer: "a2" }]);
    expect(text).toContain("Q: q1\nA: a1\n\nQ: q2\nA: a2");
  });

  it("puts nothing between the rules for no and the issue when the owner answered nothing", () => {
    const text = triagePrompt(pack);
    const bar = barText();
    const between = text.slice(text.indexOf(bar) + bar.length, text.indexOf("## Issue #9:"));
    expect(between.trim()).toBe("");
  });
});

describe("planPrompt slots", () => {
  const text = planPrompt(pack, criteriaOf(["it works"]), null);

  it("fences the ticket's title and body as markdown", () => {
    expect(text).toContain("# The ticket\n\n```markdown\n# Title\n\nBody text\n```");
  });

  it("says what was not gathered or asked", () => {
    expect(text).toContain("# Names a user meets\n\nNone gathered.");
    expect(text).toContain("# Decisions that bind this work\n\nNone.");
    expect(text).toContain("# What the owner asked of the last plan\n\nNone.");
  });
});
