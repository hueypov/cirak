import { describe, expect, it } from "vitest";
import type { Event } from "./lane.ts";
import { isTestPath, writtenFiles } from "./tests.ts";

describe("isTestPath", () => {
  it("knows test files across languages, and not source", () => {
    for (const path of ["src/a.test.ts", "web/b.spec.tsx", "tests/x.py", "pkg/__tests__/y.js", "AppTests/ScanTests.swift", "q_test.go", "test_m.py", "IngredientScannerTests/LabelTextTests.swift"])
      expect(isTestPath(path), path).toBe(true);
    for (const path of ["src/a.ts", "App/LabelText.swift", "contest.ts", "testing.md", "src/attestation.ts"]) expect(isTestPath(path), path).toBe(false);
  });
});

describe("writtenFiles", () => {
  it("names each file the test writer wrote in any round, once", () => {
    const sha = "a".repeat(40);
    const events: ReadonlyArray<Event> = [
      { _tag: "TestsBroke", sha, files: ["a.test.ts"], output: "it crashed" },
      { _tag: "TestsWritten", sha, files: ["a.test.ts", "b.test.ts"], checked: [] },
      { _tag: "Built" },
      { _tag: "MutantsAnswered", sha, files: ["c.test.ts"], killed: [], cannot: [], noise: [] },
    ];
    expect(writtenFiles(events)).toEqual(["a.test.ts", "b.test.ts", "c.test.ts"]);
    expect(writtenFiles([])).toEqual([]);
  });
});
