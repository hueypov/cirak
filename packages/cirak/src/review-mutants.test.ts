import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { type ReviewPack, reviewPrompt } from "./review.ts";

const pack: ReviewPack = {
  issue: { number: 3, title: "T", body: "Some body" },
  change: "PR #12",
  head: "abc",
  criteria: criteriaOf(["x"]),
  plan: "p",
  deviations: ["d1", "d2"],
  decisions: [],
  checks: ["lint", "test"],
  files: [{ path: "a.ts", added: 1, removed: 2, kind: "code" }],
  diff: "diff --git a/a.ts b/a.ts",
  rules: [
    { file: "AGENTS.md", text: "A" },
    { file: "CLAUDE.md", text: "C" },
  ],
  rubrics: [
    { kind: "code", text: "- **x**: y", ids: ["x"], own: null },
    { kind: "doc", text: "- **z**: w", ids: ["z"], own: null },
  ],
  noise: [],
};

describe("reviewPrompt, as the mutants found it", () => {
  it("tells the reviewer what its folder holds and what it may do", () => {
    expect(reviewPrompt(pack)).toContain(
      "Your working folder holds the code at that commit. You can read any file (Read, Grep, Glob); you cannot change anything. Code already ran the checks.",
    );
  });

  it("fences the issue's title and body as markdown", () => {
    expect(reviewPrompt(pack)).toContain("# The ticket\n\n```markdown\nT\n\nSome body\n```");
  });

  it("says (no body) for an issue without one", () => {
    expect(reviewPrompt({ ...pack, issue: { ...pack.issue, body: "" } })).toContain("```markdown\nT\n\n(no body)\n```");
  });

  it("lists each deviation on its own line", () => {
    expect(reviewPrompt(pack)).toContain("```\n- d1\n- d2\n```");
  });

  it("lists each check on its own line", () => {
    expect(reviewPrompt(pack)).toContain("# Checks at this commit\n\n- lint\n- test\n\nCode read these.");
  });

  it("says None set. when no check is set", () => {
    expect(reviewPrompt({ ...pack, checks: [] })).toContain("# Checks at this commit\n\nNone set.\n\nCode read these.");
  });

  it("separates the rule files by a blank line", () => {
    expect(reviewPrompt(pack)).toContain("```\nA\n```\n\n### CLAUDE.md");
  });

  it("separates the rubrics by a blank line", () => {
    expect(reviewPrompt(pack)).toContain("```\n- **x**: y\n```\n\n## Rubric for doc files");
  });

  it("fences the diff as diff", () => {
    expect(reviewPrompt(pack)).toContain("# The diff\n\n```diff\ndiff --git a/a.ts b/a.ts\n```");
  });
});
