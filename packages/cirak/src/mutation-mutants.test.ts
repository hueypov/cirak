import { describe, expect, it } from "vitest";
import { mutantsPrompt } from "./mutation.ts";
import type { Survived } from "./mutant.ts";

const survived = [{ mutant: "src/a.ts:1:2:abcdef", mutator: "StringLiteral", original: '"x"', replacement: '""' }] as unknown as ReadonlyArray<Survived>;
const ask = { issue: "#3", head: "abc", survived, includes: ["**/*.test.ts"], taken: [], note: null };

describe("mutantsPrompt, as the mutants found it", () => {
  it("says None. for jobs", () => {
    expect(mutantsPrompt(ask)).toContain("Each job, with the real values it names:\n\nNone.");
  });

  it("says None. for the plan's properties", () => {
    expect(mutantsPrompt(ask)).toContain("# The plan's Properties\n\nNone.");
  });
});
