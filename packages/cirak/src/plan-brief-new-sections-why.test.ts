import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

const brief = read("../briefs/plan.md").split("\n");
const intake = read("./intake.ts").split("\n");

/**
 * The why comments next to a section of plan.md: the comment lines just before its heading
 * (blank lines may sit between), and every comment from the heading up to the next heading.
 */
const briefCommentsNear = (heading: string): string[] => {
  const at = brief.findIndex((l) => l.trim() === heading);
  if (at < 0) return [];
  const near: string[] = [];
  for (let i = at - 1; i >= 0; i--) {
    const l = brief[i].trim();
    if (l === "") continue;
    if (l.startsWith("<!--") || l.endsWith("-->")) {
      near.push(l);
      continue;
    }
    break;
  }
  for (let i = at + 1; i < brief.length && !/^#\s/.test(brief[i]); i++) {
    if (brief[i].includes("<!--")) near.push(brief[i].trim());
  }
  return near.filter((c) => /<!--\s*why\b/i.test(c));
};

/**
 * The code comments next to the slot's value in intake.ts: on the same line as `slot:`,
 * or the run of `//` lines directly above it.
 */
const codeCommentsNear = (slot: string): string[] => {
  const out: string[] = [];
  intake.forEach((line, at) => {
    if (!new RegExp(`^\\s*${slot}\\s*:`).test(line)) return;
    const trailing = line.indexOf("//");
    if (trailing >= 0) out.push(line.slice(trailing));
    for (let i = at - 1; i >= 0 && /^\s*\/\//.test(intake[i]); i--) out.push(intake[i].trim());
  });
  return out;
};

/** A comment that says why the slot differs from tea: it names the slot (or its section) and tea. */
const explains = (c: string, slot: string, heading: string) =>
  /tea/i.test(c) && (c.includes(slot) || c.toLowerCase().includes(heading.replace(/^#\s*/, "").toLowerCase()));

describe("plan.md's sections that tea's plan brief does not have", () => {
  it("has a why comment next to the Done when and the owner's-ask sections, in the brief or in the code", () => {
    const sections = [
      { slot: "done_when", heading: "# Done when" },
      { slot: "asked", heading: "# What the owner asked of the last plan" },
    ];
    for (const { slot, heading } of sections) {
      expect(brief.some((l) => l.trim() === heading), `plan.md has no "${heading}" section`).toBe(true);
      const inBrief = briefCommentsNear(heading);
      const inCode = codeCommentsNear(slot).filter((c) => explains(c, slot, heading));
      expect(
        inBrief.length + inCode.length,
        `no why comment next to "${heading}" ({${slot}}) in plan.md, nor next to \`${slot}:\` in intake.ts`,
      ).toBeGreaterThan(0);
    }
  });
});
