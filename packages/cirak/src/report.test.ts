import { describe, expect, it } from "vitest";
import { prBodyOf, reportOf } from "./report.ts";

describe("reportOf", () => {
  it("reads a report and drops empty deviations", () => {
    expect(reportOf(JSON.stringify({ summary: " did it ", deviations: ["a", " "] }))).toEqual({ report: { summary: "did it", deviations: ["a"], notes: [] } });
  });

  it("refuses bad JSON, a wrong shape, or an empty summary", () => {
    for (const text of ["not json", JSON.stringify({ summary: "x" }), JSON.stringify({ summary: " ", deviations: [] })])
      expect(reportOf(text)).toHaveProperty("refused");
  });
});

describe("reportOf with tea's build fields", () => {
  it("puts ran under the summary and left, disputed and gaps in the notes, labelled, not in the deviations", () => {
    const text = JSON.stringify({ summary: "did it", deviations: ["a"], ran: ["pnpm test: passed"], left: ["port test"], disputed: ["finding 2"], gaps: ["no glossary"] });
    expect(reportOf(text)).toEqual({
      report: {
        summary: "did it\n\nChecks the builder ran:\n- pnpm test: passed",
        deviations: ["a"],
        notes: ["Left undone: port test", "Disputed: finding 2", "Unclear in the brief or notes: no glossary"],
      },
    });
  });
});

describe("prBodyOf", () => {
  it("has the summary, the deviations, the notes and the closing line", () => {
    const body = prBodyOf({ summary: "did it", deviations: ["skipped X"], notes: ["Left undone: Y"] }, 4);
    expect(body).toContain("did it");
    expect(body).toContain("- skipped X");
    expect(body).toContain("- Left undone: Y");
    expect(body).toContain("Closes #4");
    expect(prBodyOf({ summary: "did it", deviations: [], notes: [] }, 4)).toContain("Followed the plan.");
  });
});
