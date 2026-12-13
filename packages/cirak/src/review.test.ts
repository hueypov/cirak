import { describe, expect, it } from "vitest";
import { eventOfReview, gateReview, MAX_DIFF, type ReviewPack, reviewPrompt } from "./review.ts";

const sha = "a".repeat(40);
const pack: ReviewPack = {
  issue: { number: 3, title: "Clean up OCR text", body: "body" },
  pr: 13,
  head: sha,
  doneWhen: ["E160B stays a letter"],
  plan: "the plan",
  deviations: ["used a regex, not a parser: simpler"],
  checks: ["build"],
  files: [{ path: "a.swift", added: 3, removed: 1 }],
  diff: "+let x = 1\n",
  rules: [{ file: "AGENTS.md", text: "Use ``` fences ```" }],
};

describe("gateReview", () => {
  it("starts no reviewer on an empty or oversized diff", () => {
    expect(gateReview(pack)).toBeNull();
    expect(gateReview({ ...pack, files: [] })).toContain("changes no file");
    expect(gateReview({ ...pack, diff: "x".repeat(MAX_DIFF + 1) })).toContain("Split it");
  });
});

describe("reviewPrompt", () => {
  it("puts the builder's deviations before the diff, or says there are none", () => {
    const text = reviewPrompt(pack);
    expect(text).toContain("used a regex, not a parser");
    expect(text.indexOf("left the plan")).toBeLessThan(text.indexOf("## Diff"));
    expect(reviewPrompt({ ...pack, deviations: [] })).toContain("Nowhere, it says.");
  });

  it("hands over everything code read, and nothing in a file can close its fence", () => {
    const text = reviewPrompt(pack);
    for (const part of ["E160B stays a letter", "the plan", "a.swift (+3 -1)", "+let x = 1", "### AGENTS.md"]) expect(text).toContain(part);
    expect(text).toContain("````\nUse ``` fences ```\n````");
  });
});

describe("eventOfReview", () => {
  const finding = { path: "a.swift", line: 4, what: "eats B", why: "breaks done-when" };

  it("turns a form into the lane's event", () => {
    expect(eventOfReview({ pass: true, findings: [] }, sha)).toEqual({ event: { _tag: "ReviewPassed", sha } });
    expect(eventOfReview({ pass: false, findings: [finding, { ...finding, line: null }] }, sha)).toEqual({
      event: { _tag: "ReviewFailed", sha, findings: ["a.swift:4 — eats B — breaks done-when", "a.swift — eats B — breaks done-when"] },
    });
  });

  it("refuses a form that contradicts itself or does not fit", () => {
    expect(eventOfReview({ pass: true, findings: [finding] }, sha)).toHaveProperty("refused");
    expect(eventOfReview({ pass: false, findings: [] }, sha)).toHaveProperty("refused");
    expect(eventOfReview({ pass: "yes" }, sha)).toHaveProperty("refused");
  });
});
