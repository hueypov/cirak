import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { readyToMerge } from "./ready.ts";

const note = readFileSync(fileURLToPath(new URL("../../../docs/tea-parity-11.md", import.meta.url)), "utf8");
const srcDir = fileURLToPath(new URL(".", import.meta.url));

/** The text of a "## " section whose heading matches `heading`, up to the next "## ". */
const sectionOf = (heading: RegExp): string => {
  const lines = note.split("\n");
  const start = lines.findIndex((l) => /^## /.test(l) && heading.test(l));
  expect(start, `the note has a section matching ${heading}`).toBeGreaterThanOrEqual(0);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^## /.test(l));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
};

/** Words that name the case of a head with no CI at all. */
const noCi = /\bno CI\b|\bwithout CI\b|\bno (required )?checks\b|CI is absent|absent CI|`None`|ci:\s*"None"/i;

const sha = "a".repeat(40);
const proof = {
  pr: 7,
  sha,
  criteria: criteriaOf(["one", "two"]),
  judged: [
    { id: "c1", version: 1 },
    { id: "c2", version: 1 },
  ],
  head: sha,
  ci: "None" as const,
  tested: "m",
  tip: "m",
  goesInto: "main",
  base: "main",
};

const allTestText = (): string =>
  readdirSync(srcDir)
    .filter((f) => f.endsWith(".test.ts"))
    .map((f) => readFileSync(`${srcDir}/${f}`, "utf8"))
    .join("\n");

describe("tea parity note, a head with no CI", () => {
  it("settles the no-CI merge gap: matched to tea with a named test, or listed as an owner decision", () => {
    const merge = sectionOf(/Merge proof/i);
    expect(merge, "the merge-proof section names the case of a head with no CI, where çırak and tea differ").toMatch(noCi);

    const stillReadies = "ready" in readyToMerge(proof);
    if (stillReadies) {
      // Not fixed: the note must call it a difference and hand it to the owner.
      const bullets = merge.split("\n").filter((l) => l.startsWith("- ") && noCi.test(l));
      const refs = bullets.flatMap((b) => [...b.matchAll(/\*\*(D\d+)\*\*/g)].map((m) => m[1]!));
      expect(refs.length, "a merge-proof bullet on the no-CI case points to an owner decision (→ **Dn**)").toBeGreaterThan(0);
      expect(
        bullets.some((b) => /^\s*-\s*Checks green at that head\.\s*Tea:/.test(b) && !/\*\*D\d+\*\*/.test(b)),
        "the no-CI case is not left as 'same'",
      ).toBe(false);

      const decisions = sectionOf(/Decisions for the owner/i);
      const blocks = decisions.split(/\n(?=- \*\*D\d+\.)/);
      const settled = refs.some((id) => {
        const block = blocks.find((b) => b.trimStart().startsWith(`- **${id}.`));
        return block !== undefined && noCi.test(block) && /Options/i.test(block) && /Lean/i.test(block);
      });
      expect(settled, "the owner decision on the no-CI case has options and a lean").toBe(true);
    } else {
      // Fixed: the note names the test, and that test exists.
      const titles = [...merge.matchAll(/"([^"]+)"/g)].map((m) => m[1]!).filter((t) => noCi.test(t) || /CI/.test(t));
      expect(titles.length, "the merge-proof section names the test for the no-CI fix").toBeGreaterThan(0);
      const tests = allTestText();
      expect(
        titles.some((t) => tests.includes(t)),
        "a test named in the note for the no-CI fix exists in packages/cirak/src",
      ).toBe(true);
    }
  });
});
