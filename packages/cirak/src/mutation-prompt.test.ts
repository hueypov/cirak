import { describe, expect, it } from "vitest";
import { mutantsPrompt } from "./mutation.ts";
import type { Survived } from "./mutant.ts";

const survived = [
  { mutant: "src/a.ts:1:2:abcdef", mutator: "StringLiteral", original: '"x"', replacement: '""' },
  { mutant: "src/b.ts:3:4:123456", mutator: "BooleanLiteral", original: "true", replacement: "false" },
] as unknown as ReadonlyArray<Survived>;

const ask = { issue: "#3", head: "abc", survived, includes: ["**/*.test.ts", "fixtures/**"], taken: ["a.test.ts"], note: null };

describe("mutantsPrompt slots", () => {
  it("lists each survivor on its own line", () => {
    expect(mutantsPrompt(ask)).toContain('- src/a.ts:1:2:abcdef (StringLiteral): `"x"` made `""`\n- src/b.ts:3:4:123456 (BooleanLiteral): `true` made `false`');
  });

  it("lists each include as a path on its own line", () => {
    expect(mutantsPrompt(ask)).toContain("Only new files that match one of these:\n\n- `**/*.test.ts`\n- `fixtures/**`");
  });

  it("names the repo's test command, the plan's Properties and the owner's decisions", () => {
    const property = { id: "p1", when: "a runs", result: "b", why: "c", behavior: "new" as const, code: [] };
    const text = mutantsPrompt({
      ...ask,
      testCommand: ["pnpm", "vitest", "run"],
      properties: [property],
      decisions: [{ id: "q1", ask: "Who uses it?", answer: "Cooks" }],
    });
    expect(text).toContain("runs it with `pnpm vitest run` after you");
    expect(text).toContain('"when": "a runs"');
    expect(text).toContain("q1: Who uses it?\n  answer: Cooks");
  });

  it("says None. when there was no last try", () => {
    expect(mutantsPrompt(ask)).toContain("# Last time\n\nNone.");
  });
});
