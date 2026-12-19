import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { type ReviewPack, reviewPrompt } from "./review.ts";

const pack: ReviewPack = {
  issue: { number: 3, title: "T", body: "" },
  change: "PR #12",
  head: "abc",
  criteria: criteriaOf(["x"]),
  plan: "p",
  deviations: ["d1", "d2"],
  decisions: [
    { id: "q1", ask: "A1?", answer: "yes" },
    { id: "q2", ask: "A2?", answer: "no" },
  ],
  checks: ["lint", "test"],
  files: [
    { path: "a.ts", added: 1, removed: 2, kind: "code" },
    { path: "b.md", added: 3, removed: 0, kind: "doc" },
  ],
  diff: "diff --git a/a.ts b/a.ts",
  rules: [
    { file: "AGENTS.md", text: "A" },
    { file: "CLAUDE.md", text: "C" },
  ],
  rubrics: [{ kind: "code", text: "- **x**: y", ids: ["x"], own: null }],
  noise: [],
};

describe("reviewPrompt slots", () => {
  const text = reviewPrompt(pack);

  it("says (no body) in the fenced ticket when the issue has none", () => {
    expect(text).toContain("# The ticket\n\n```markdown\nT\n\n(no body)\n```");
  });

  it("lists each changed file on its own line", () => {
    expect(text).toContain("- a.ts (+1 -2, code)\n- b.md (+3 -0, doc)");
  });

  it("lists each deviation on its own line", () => {
    expect(text).toContain("- d1\n- d2");
  });

  it("lists each check on its own line", () => {
    expect(text).toContain("# Checks at this commit\n\n- lint\n- test\n");
  });

  it("separates the rule files by a blank line", () => {
    expect(text).toContain("```\nA\n```\n\n### CLAUDE.md");
  });

  it("lists each decision on its own lines", () => {
    expect(text).toContain("q1: A1?\n  answer: yes\nq2: A2?\n  answer: no");
  });

  it("names the rubrics' kinds, with the comment line under them gone", () => {
    expect(text).toContain("one of code.\n- `source` and `ref`");
  });

  it("sets no focus", () => {
    const after = "Old names and old faults elsewhere are not findings.";
    const between = text.slice(text.indexOf(after) + after.length, text.indexOf("Say plainly if you find nothing wrong."));
    expect(between.trim()).toBe("");
  });

  it("sends no note", () => {
    const after = "Code already ran the checks.";
    const between = text.slice(text.indexOf(after) + after.length, text.indexOf("# The ticket"));
    expect(between.trim()).toBe("");
  });
});
