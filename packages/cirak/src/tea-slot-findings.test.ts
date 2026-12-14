import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { mutantsPrompt, mutantsForm } from "./mutation.ts";
import { planForm } from "./intake.ts";
import { writerForm } from "./testwriter.ts";
import type { Survived } from "./mutant.ts";

const source = (file: string) => readFileSync(new URL(`./${file}`, import.meta.url), "utf8");

/** The text of mutantsPrompt's definition, up to the next top-level const. */
const mutantsPromptSource = () => {
  const text = source("mutation.ts");
  const start = text.indexOf("export const mutantsPrompt");
  const rest = text.slice(start + 1);
  const end = rest.search(/\n(export )?const /);
  return end === -1 ? text.slice(start) : text.slice(start, start + 1 + end);
};

const survived = [
  { mutant: "src/a.ts:1:2:abcdef", mutator: "StringLiteral", original: '"x"', replacement: '""' },
] as unknown as ReadonlyArray<Survived>;

const keys = (schema: unknown): ReadonlyArray<string> => Object.keys((schema as { properties?: Record<string, unknown> }).properties ?? {});

describe("review findings for #28", () => {
  it("fills test_command, properties and decided with çırak's real data, not stand-in phrases", () => {
    const ask = { issue: "#3", head: "abc", survived, includes: ["**/*.test.ts"], taken: [], note: null };
    expect(mutantsPrompt(ask as Parameters<typeof mutantsPrompt>[0])).not.toContain("the repo's test command");
    expect(source("mutation.ts")).not.toContain("the repo's test command");
    expect(source("testwriter.ts")).not.toContain("the repo's test command");
    const fn = mutantsPromptSource();
    expect(fn).not.toMatch(/\bproperties:\s*"None\."/);
    expect(fn).not.toMatch(/\bdecided:\s*"None\."/);
  });

  // tea program.ts:1490 is `mutants: (at) =>`, whose tell has the `survived` slot. :660 is
  // `writtenAgain`, the test writer's redo, which has no `survived` slot. The review had these swapped.
  it("mutantsPrompt cites tea program.ts:1490, the mutants step, as where its slots come from", () => {
    const fn = mutantsPromptSource();
    expect(fn).toMatch(/program\.ts:1490\b[^\n]*`mutants` step/);
  });

  it("adds the fields tea's briefs ask for to çırak's forms", () => {
    expect(keys(planForm)).toEqual(expect.arrayContaining(["gaps", "questions"]));
    const property = (planForm.properties as unknown as { properties: { items: unknown } }).properties.items;
    expect(keys(property)).toContain("tool");
    expect(keys(writerForm)).toEqual(expect.arrayContaining(["gaps", "plants"]));
    expect(keys(mutantsForm)).toContain("gaps");
  });
});
