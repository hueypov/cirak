import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const note = readFileSync(fileURLToPath(new URL("../../../docs/tea-parity-11.md", import.meta.url)), "utf8");

/** Top-level bullets listed under each "**Differs.**" heading in the note. */
const differsBullets = (): Array<string> => {
  const lines = note.split("\n");
  const out: Array<string> = [];
  let inDiffers = false;
  for (const line of lines) {
    if (/^\*\*Differs\.\*\*/.test(line.trim())) {
      inDiffers = true;
      continue;
    }
    if (/^\*\*/.test(line.trim()) || /^#{1,6} /.test(line)) {
      inDiffers = false;
      continue;
    }
    if (inDiffers && line.startsWith("- ")) out.push(line);
  }
  return out;
};

/** The decision ids (D1, D2, ...) listed under "## Decisions for the owner". */
const ownerDecisions = (): Set<string> => {
  const start = note.search(/^## Decisions for the owner/m);
  expect(start, "the note has a '## Decisions for the owner' section").toBeGreaterThanOrEqual(0);
  const rest = note.slice(start + 1);
  const end = rest.search(/^## /m);
  const section = end < 0 ? rest : rest.slice(0, end);
  return new Set([...section.matchAll(/^- \*\*(D\d+)\./gm)].map((m) => m[1]!));
};

describe("tea parity note, differing items", () => {
  it("ends every item listed under Differs as an owner decision or a fix with a named test", () => {
    const bullets = differsBullets();
    expect(bullets.length, "the note lists some differing items").toBeGreaterThan(0);
    const decisions = ownerDecisions();
    for (const bullet of bullets) {
      const ref = bullet.match(/→\s*\*\*(D\d+)\*\*/);
      const fixedWithTest = /\bfixed\b/i.test(bullet) && /"[^"]+"/.test(bullet);
      const ok = (ref !== null && decisions.has(ref[1]!)) || fixedWithTest;
      expect(
        ok,
        `a 'Differs' item is neither under 'Decisions for the owner' nor fixed with a named test: ${bullet}`,
      ).toBe(true);
      expect(bullet, `a 'Differs' item settles itself: ${bullet}`).not.toMatch(/no decision needed/i);
    }
  });
});
