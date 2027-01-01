import { expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { readyRules, readyToMerge } from "./ready.ts";

const sha = "a".repeat(40);
const main = "b".repeat(40);
const rules = { pr: 7, sha, head: sha, ci: "Green" as const, tested: main, tip: main, goesInto: "main", base: "main" };
const feature = { ...rules, criteria: criteriaOf(["Preserve every line"]), judged: [{ id: "c1", version: 1 }] };

it("p10: a proof with no check at the head is refused for the feature PR and the rule-changes PR", () => {
  // The rest of each proof is good: with a green check both are ready.
  expect(readyToMerge(feature)).toHaveProperty("ready");
  expect(readyRules(rules)).toHaveProperty("ready");

  for (const answer of [readyToMerge({ ...feature, ci: "None" }), readyRules({ ...rules, ci: "None" })]) {
    expect(answer).not.toHaveProperty("ready");
    expect("not" in answer ? answer.not.length : 0).toBeGreaterThan(0);
  }
});
