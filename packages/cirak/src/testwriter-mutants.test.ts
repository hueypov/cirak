import { describe, expect, it } from "vitest";
import { findingProperties, writerPrompt } from "./testwriter.ts";

describe("writerPrompt, as the mutants found it", () => {
  it("says None. when the plan fixed no names", () => {
    const text = writerPrompt({
      issue: "#3 T",
      plan: "p",
      base: "abc",
      on: "default",
      properties: findingProperties(["x"]),
      decisions: [],
      api: null,
      box: { includes: ["**/*.test.ts"], taken: [] },
      testCommand: [],
      redo: null,
    });
    expect(text).toContain("# Names the plan fixed\n\nNone.");
  });
});
