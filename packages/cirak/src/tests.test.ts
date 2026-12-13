import { describe, expect, it } from "vitest";
import { isTestPath, silentTestChanges } from "./tests.ts";

describe("isTestPath", () => {
  it("knows test files across languages, and not source", () => {
    for (const path of ["src/a.test.ts", "web/b.spec.tsx", "tests/x.py", "pkg/__tests__/y.js", "AppTests/ScanTests.swift", "q_test.go", "test_m.py", "IngredientScannerTests/LabelTextTests.swift"])
      expect(isTestPath(path), path).toBe(true);
    for (const path of ["src/a.ts", "App/LabelText.swift", "contest.ts", "testing.md", "src/attestation.ts"]) expect(isTestPath(path), path).toBe(false);
  });
});

describe("silentTestChanges", () => {
  it("names each changed test file no deviation mentions", () => {
    expect(silentTestChanges(["a.test.ts", "b.test.ts"], ["changed b.test.ts: its fixture was wrong"])).toEqual(["a.test.ts"]);
    expect(silentTestChanges([], [])).toEqual([]);
  });
});
