import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { NO_CHECKS, readyRules, readyToMerge } from "./ready.ts";

const sha = "a".repeat(40);
const criteria = criteriaOf(["one", "two"]);
const proof = {
  pr: 7,
  sha,
  criteria,
  judged: [
    { id: "c1", version: 1 },
    { id: "c2", version: 1 },
  ],
  head: sha,
  ci: "Green" as const,
  tested: "m",
  tip: "m",
};

describe("a head with no GitHub checks (#39, D9)", () => {
  it("refuses an otherwise complete proof with ci None, giving only NO_CHECKS, which names setup-cirak and adding a workflow", () => {
    expect(readyToMerge({ ...proof, ci: "None" })).toEqual({ not: [NO_CHECKS] });
    expect(NO_CHECKS).toMatch(/setup-cirak/);
    expect(NO_CHECKS).toMatch(/workflow/i);
  });

  it("refuses the rules PR on a head with ci None, with NO_CHECKS among the reasons", () => {
    const { criteria: _c, judged: _j, ...rest } = proof;
    const answer = readyRules({ ...rest, ci: "None" });
    expect(answer).not.toHaveProperty("ready");
    expect("not" in answer ? answer.not : []).toContain(NO_CHECKS);
  });
});
