import { describe, expect, it } from "vitest";
import { DEFAULT_RUBRICS, checksOf, rubricFor } from "./rubric.ts";

describe("default code rubric", () => {
  it("keeps bug beside tea's standing checks when the repo has no rubric file", () => {
    const rubric = rubricFor("code", () => null);
    expect(rubric.own).toBeNull();
    expect(rubric.text).toBe(DEFAULT_RUBRICS.code);
    expect(rubric.ids).toContain("bug");
    for (const id of ["tests-prove-it", "no-silent-catch", "no-guess-on-unknown", "smallest-change", "no-secret"]) {
      expect(rubric.ids).toContain(id);
    }
    expect(checksOf(DEFAULT_RUBRICS.code)).toContain("bug");
  });
});
