import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { type ReviewPack, reviewPrompt } from "./review.ts";

// Each prompt is built inside its own `it`, so per-test coverage ties the slot code to the test that reads it.
const pack: ReviewPack = {
  issue: { number: 3, title: "T", body: "B" },
  change: "PR #12",
  head: "abc",
  criteria: criteriaOf(["x"]),
  plan: "p",
  deviations: ["d1"],
  decisions: [],
  checks: ["lint"],
  files: [
    { path: "a.ts", added: 1, removed: 2, kind: "code" },
    { path: "b.md", added: 3, removed: 0, kind: "doc" },
  ],
  diff: "diff --git a/a.ts b/a.ts",
  rules: [{ file: "AGENTS.md", text: "A" }],
  rubrics: [{ kind: "code", text: "- **x**: y", ids: ["x"], own: null }],
  noise: [],
};

describe("reviewPrompt slots, each built in its test", () => {
  it("says None. under # The rules when there is no rule file", () => {
    expect(reviewPrompt({ ...pack, rules: [] })).toContain("# The rules\n\nNone.\n\n# Rubrics");
  });

  it("names the ticket by its number in the criteria section", () => {
    expect(reviewPrompt(pack)).toContain("From #3. A box shows the ticket today.");
  });

  it("puts each changed file on its own line", () => {
    expect(reviewPrompt(pack)).toContain("# The changed files\n\n- a.ts (+1 -2, code)\n- b.md (+3 -0, doc)\n\n# What the builder declared");
  });

  it("sets no focus between the rules line and the closing advice", () => {
    expect(reviewPrompt(pack)).toContain(
      "Old names and old faults elsewhere are not findings.\n\n\n\nSay plainly if you find nothing wrong.",
    );
  });
});
