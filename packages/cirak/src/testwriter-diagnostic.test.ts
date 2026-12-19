import { describe, expect, it } from "vitest";
import { diagnosticOf, type Report } from "./testwriter.ts";

const OUT = "JSON report written to /tmp/out.json";

describe("diagnosticOf: the runner's real error, or the output when the report has none", () => {
  it("an empty report gives the terminal output, unchanged", () => {
    const report: Report = { testResults: [] };
    expect(diagnosticOf(report, OUT)).toBe(OUT);
  });

  it("files with no message (missing or null) and no failures give the terminal output", () => {
    const report = {
      testResults: [
        { name: "/r/src/a.test.ts", status: "passed", assertionResults: [] },
        { name: "/r/src/b.test.ts", status: "passed", message: null, assertionResults: [] },
      ],
    } as unknown as Report;
    expect(diagnosticOf(report, OUT)).toBe(OUT);
  });

  it("a file's load error in the report is the diagnostic, not the output", () => {
    const report: Report = {
      testResults: [{ name: "/r/src/x.test.ts", status: "failed", message: "ReferenceError: Cannot access 'posted' before initialization", assertionResults: [] }],
    };
    expect(diagnosticOf(report, OUT)).toBe("ReferenceError: Cannot access 'posted' before initialization");
  });

  it("a named test's failure message in the report is the diagnostic, not the output", () => {
    const report: Report = {
      testResults: [
        {
          name: "/r/src/x.test.ts",
          status: "failed",
          message: "",
          assertionResults: [{ title: "p1", status: "failed", failureMessages: ["AssertionError: expected 1 to be 2"] }],
        },
      ],
    };
    expect(diagnosticOf(report, OUT)).toBe("AssertionError: expected 1 to be 2");
  });

  it("tests with no failure messages (missing or null) add nothing, so the output is used", () => {
    const report = {
      testResults: [
        {
          name: "/r/src/x.test.ts",
          status: "passed",
          message: "",
          assertionResults: [
            { title: "p1", status: "passed" },
            { title: "p2", status: "passed", failureMessages: null },
          ],
        },
      ],
    } as unknown as Report;
    expect(diagnosticOf(report, OUT)).toBe(OUT);
  });
});
