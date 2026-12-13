import { describe, expect, it } from "vitest";
import { prBodyOf, reportOf } from "./report.ts";

describe("reportOf", () => {
  it("reads a report and drops empty deviations", () => {
    expect(reportOf(JSON.stringify({ summary: " did it ", deviations: ["a", " "] }))).toEqual({ report: { summary: "did it", deviations: ["a"] } });
  });

  it("refuses bad JSON, a wrong shape, or an empty summary", () => {
    for (const text of ["not json", JSON.stringify({ summary: "x" }), JSON.stringify({ summary: " ", deviations: [] })])
      expect(reportOf(text)).toHaveProperty("refused");
  });
});

describe("prBodyOf", () => {
  it("lists mutants no test caught as advice, only when there are some", () => {
    expect(prBodyOf({ summary: "s", deviations: [] }, 4, ["a.ts:3 EqualityOperator: `>` → `>=`"])).toContain("## Mutants no test caught (advice)\n\n- a.ts:3");
    expect(prBodyOf({ summary: "s", deviations: [] }, 4)).not.toContain("Mutants");
  });

  it("has the summary, the deviations and the closing line", () => {
    const body = prBodyOf({ summary: "did it", deviations: ["skipped X"] }, 4);
    expect(body).toContain("did it");
    expect(body).toContain("- skipped X");
    expect(body).toContain("Closes #4");
    expect(prBodyOf({ summary: "did it", deviations: [] }, 4)).toContain("Followed the plan.");
  });
});
