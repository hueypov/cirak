import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { RULE_FILES, type ReviewPack, reviewPrompt } from "./review.ts";

const pack: ReviewPack = {
  issue: { number: 3, title: "T", body: "" },
  change: "PR #12",
  head: "abc",
  criteria: criteriaOf(["x"]),
  plan: "p",
  deviations: [],
  decisions: [],
  checks: [],
  files: [{ path: "a.ts", added: 1, removed: 0, kind: "code" }],
  diff: "diff --git a/a.ts b/a.ts",
  rules: RULE_FILES.map((file) => ({ file, text: `rules in ${file}` })),
  rubrics: [{ kind: "code", text: "- **x**: y", ids: ["x"], own: null }],
  noise: [],
};

describe("review prompt rule files", () => {
  it("names in the form's file line the same rule files the code sends and accepts", () => {
    const text = reviewPrompt(pack);
    const line = text.split("\n").find((l) => l.startsWith("- `file`:"));
    expect(line).toBeDefined();
    const named = RULE_FILES.filter((file) => line!.includes(file));
    // Either the line lists every rule file code sends and accepts, or it lists none and points at the rules sent.
    expect(named.length === 0 || named.length === RULE_FILES.length, `file line: ${line}`).toBe(true);
    // Every rule file code sends reaches the reviewer under # The rules.
    for (const file of RULE_FILES) expect(text).toContain(`### ${file}`);
  });
});
