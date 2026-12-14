import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { testCommandWords } from "./testwriter.ts";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

// Where the writer and mutants prompts get their no-test-command words, and the brief comments on that slot.
const sources = ["./testwriter.ts", "./mutation.ts", "../briefs/test-writer.md", "../briefs/test-writer-mutants.md"].map(
  (rel) => ({ rel, text: read(rel) }),
);

/** Lines of comment text (// or block or HTML) that cite the owner's 2026-12-14 decision. */
const citing = sources.flatMap(({ rel, text }) =>
  text
    .split("\n")
    .filter((line) => /\/\/|\/\*|^\s*\*|<!--/.test(line) && line.includes("2026-12-14"))
    .map((line) => `${rel}: ${line.trim()}`),
);

describe("no test command words in the writer and mutants prompts", () => {
  it("uses the owner's decided words for no test command, or declares the deviation, citing the 2026-12-14 decision", () => {
    expect(citing.length, "a comment at the change cites the owner's 2026-12-14 decision").toBeGreaterThan(0);
    const words = testCommandWords(null);
    const declared = citing.some((line) => /deviat/i.test(line));
    expect(
      words.includes("the repo's tests") || declared,
      `with no test command the words are "the repo's tests" (as buildBrief), or the deviation is declared; got: ${words}`,
    ).toBe(true);
  });
});
