import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** The comment lines (// or block) just above briefs.ts's exam slot, and any comment on the slot's own line. */
const examSlotComment = (): string => {
  const source = readFileSync(fileURLToPath(new URL("./briefs.ts", import.meta.url)), "utf8").split("\n");
  const at = source.findIndex((line) => /^\s*exam:/.test(line));
  expect(at, "briefs.ts fills no exam slot").toBeGreaterThan(0);
  const lines: string[] = [];
  const own = source[at]!;
  const trailing = own.indexOf("//");
  if (trailing >= 0) lines.push(own.slice(trailing));
  for (let i = at - 1; i >= 0; i--) {
    const line = source[i]!;
    if (!/^\s*(\/\/|\/\*|\*)/.test(line)) break;
    lines.unshift(line);
  }
  return lines.join("\n");
};

describe("build brief exam slot comment", () => {
  it("cites the owner's 2026-12-14 decision where the exam slot goes past tea", () => {
    const comment = examSlotComment();
    expect(comment, "the exam slot has a comment above it").not.toBe("");
    expect(comment, "the comment at the exam slot cites the owner's 2026-12-14 decision").toMatch(/2026-12-14/);
  });
});
