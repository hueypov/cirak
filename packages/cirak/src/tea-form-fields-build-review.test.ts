import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { REPORT_SHAPE } from "./report.ts";
import { reviewForm } from "./review.ts";

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../briefs/${name}.md`, import.meta.url)), "utf8");

/** Every HTML comment in a brief file. */
const commentsOf = (raw: string) => [...raw.matchAll(/<!--[\s\S]*?-->/g)].map((m) => m[0]);

/** A comment that cites an owner's recorded decision: it says "decision" and gives its date. */
const citesDecision = (comment: string) => /decision/i.test(comment) && /\d{4}-\d{2}-\d{2}/.test(comment);

/**
 * Each field tea's brief asks for is either in çırak's form, or left out under an owner's decision that the brief's
 * comment cites. Returns the fields that are neither.
 */
const unsettled = (fields: ReadonlyArray<string>, inForm: (f: string) => boolean, raw: string): ReadonlyArray<string> => {
  const comments = commentsOf(raw);
  return fields.filter((f) => {
    if (inForm(f)) return false;
    const about = comments.filter((c) => c.includes(`\`${f}\``));
    return !(about.length > 0 && about.some(citesDecision));
  });
};

describe("tea's build and review form fields in çırak's forms", () => {
  it("puts tea's build fields left, gaps, disputed and ran in the report form, or cites an owner's decision to leave each out", () => {
    const fields = ["left", "gaps", "disputed", "ran"];
    const missing = unsettled(fields, (f) => REPORT_SHAPE.includes(`"${f}"`), read("build"));
    expect(missing, "build fields neither in REPORT_SHAPE nor left out under a cited, dated owner decision in build.md").toEqual([]);
  });

  it("puts tea's review field gaps in the review form, or cites an owner's decision to leave it out", () => {
    const keys = Object.keys(reviewForm.properties);
    const missing = unsettled(["gaps"], (f) => keys.includes(f), read("review"));
    expect(missing, "review fields neither in reviewForm nor left out under a cited, dated owner decision in review.md").toEqual([]);
  });
});
