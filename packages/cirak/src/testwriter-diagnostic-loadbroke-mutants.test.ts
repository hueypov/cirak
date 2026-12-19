import { describe, expect, it } from "vitest";
import { diagnosticOf, loadBroke, type Report } from "./testwriter.ts";

const TDZ = "ReferenceError: Cannot access 'posted' before initialization";

const fileOf = (name: string, extra: Record<string, unknown> = {}) => ({ name, assertionResults: [], ...extra });
const failing = (title: string, failureMessages: ReadonlyArray<string>) => ({ ancestorTitles: [], title, fullName: title, status: "failed", failureMessages });
const report = (...testResults: ReadonlyArray<unknown>) => ({ testResults }) as unknown as Report;

describe("diagnosticOf: which text goes back to the writer", () => {
  it("an empty list of drafted files reads every file, as with no list", () => {
    const r = report(fileOf("/r/src/a.test.ts", { status: "failed", message: "A-ERR" }));
    expect(diagnosticOf(r, "OUT", [])).toBe("A-ERR");
  });

  it("with drafted files named, takes only their message, not another file's", () => {
    const r = report(
      fileOf("/r/src/b.test.ts", { status: "failed", message: "B-ERR" }),
      fileOf("/r/src/a.test.ts", { status: "failed", message: "A-ERR" }),
    );
    expect(diagnosticOf(r, "OUT", ["src/a.test.ts"])).toBe("A-ERR");
  });

  it("a file counts when it is any one of the drafted files", () => {
    const r = report(fileOf("/r/src/a.test.ts", { status: "failed", message: "A-ERR" }));
    expect(diagnosticOf(r, "OUT", ["src/a.test.ts", "src/c.test.ts"])).toBe("A-ERR");
  });

  it("a blank file message adds nothing", () => {
    const r = report(
      fileOf("/r/src/a.test.ts", { status: "failed", message: "   " }),
      fileOf("/r/src/b.test.ts", { status: "failed", message: "B-ERR" }),
    );
    expect(diagnosticOf(r, "OUT")).toBe("B-ERR");
  });

  it("a file message is trimmed", () => {
    const r = report(fileOf("/r/src/a.test.ts", { status: "failed", message: `  ${TDZ} \n` }));
    expect(diagnosticOf(r, "OUT", ["src/a.test.ts"])).toBe(TDZ);
  });

  it("blank failure messages add nothing, and the rest are trimmed", () => {
    const r = report(fileOf("/r/src/a.test.ts", { status: "failed", message: "", assertionResults: [failing("t", ["  ", " F-ERR \n"])] }));
    expect(diagnosticOf(r, "OUT")).toBe("F-ERR");
  });

  it("a drafted file's load message comes first, without its assertion text", () => {
    const r = report(fileOf("/r/src/a.test.ts", { status: "failed", message: "A-ERR", assertionResults: [failing("t", ["F-ERR"])] }));
    expect(diagnosticOf(r, "OUT", ["src/a.test.ts"])).toBe("A-ERR");
  });
});

describe("loadBroke: which kept files still fail to load", () => {
  it("looks up each path's own file, not the first file in the report", () => {
    const r = report(
      fileOf("src/b.test.ts", { status: "failed", message: "", assertionResults: [failing("b", ["AssertionError"])] }),
      fileOf("src/a.test.ts", { status: "failed", message: TDZ }),
    );
    expect(loadBroke(r, ["src/a.test.ts"])).toEqual(["src/a.test.ts"]);
  });

  it("matches a report path that ends with the path", () => {
    const r = report(
      fileOf("/r/src/b.test.ts", { status: "failed", message: "", assertionResults: [failing("b", ["AssertionError"])] }),
      fileOf("/r/src/a.test.ts", { status: "failed", message: TDZ }),
    );
    expect(loadBroke(r, ["src/a.test.ts"])).toEqual(["src/a.test.ts"]);
  });

  it("a file that passed with no tests is not broken", () => {
    const r = report(fileOf("src/a.test.ts", { status: "passed", message: "" }));
    expect(loadBroke(r, ["src/a.test.ts"])).toEqual([]);
  });

  it("a file with no status that failed to load is broken", () => {
    const r = report(fileOf("src/a.test.ts", { message: TDZ }));
    expect(loadBroke(r, ["src/a.test.ts"])).toEqual(["src/a.test.ts"]);
  });
});
