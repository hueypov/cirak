import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { eventOfReview, gateReview, MAX_DIFF, type ReviewPack, reviewPrompt } from "./review.ts";
import { chooseRubric, DEFAULT_RUBRIC, rubricOf } from "./rubric.ts";

const sha = "a".repeat(40);
const pack: ReviewPack = {
  issue: { number: 3, title: "Clean up OCR text", body: "body" },
  pr: 13,
  head: sha,
  criteria: criteriaOf(["E160B stays a letter"]),
  plan: "the plan",
  deviations: ["used a regex, not a parser: simpler"],
  checks: ["build"],
  files: [{ path: "a.swift", added: 3, removed: 1 }],
  diff: "+let x = 1\n",
  rules: [{ file: "AGENTS.md", text: "Use ``` fences ```" }],
  rubric: chooseRubric(null),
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
  const criteria = criteriaOf(["E160B stays a letter", "tests cover it"]);
  const rubric = rubricOf(DEFAULT_RUBRIC);
  const pass = (id: string) => ({ id, grade: "pass", where: ["a.swift:4"], test: "keepsE160B", says: "the regex keeps it", limit: null });
  const finding = { rule: "bug", path: "a.swift", line: 4, what: "eats B", why: "wrong code" };
  const review = (form: object) => eventOfReview(form, sha, criteria, rubric);

  it("passes when every row passes and nothing is found, at each line's version", () => {
    expect(review({ rows: [pass("c1"), pass("c2")], findings: [] })).toEqual({
      event: { _tag: "ReviewPassed", sha, judged: [{ id: "c1", version: 1 }, { id: "c2", version: 1 }] },
    });
  });

  it("fails on a failed row or any finding, and says which", () => {
    expect(review({ rows: [pass("c1"), { ...pass("c2"), grade: "fail", where: [], says: "no test" }], findings: [finding, { ...finding, line: null }] })).toEqual({
      event: { _tag: "ReviewFailed", sha, findings: ["c2 not met — no test", "[bug] a.swift:4 — eats B — wrong code", "[bug] a.swift — eats B — wrong code"] },
    });
  });

  it("stops for the owner when a row could not be seen and nothing else is wrong", () => {
    expect(review({ rows: [pass("c1"), { ...pass("c2"), grade: "unseen", where: [], says: "needs a device" }], findings: [] })).toMatchObject({
      event: { _tag: "Stuck" },
    });
  });

  it("refuses a sheet with a missing, unknown or doubled row, a pass with no lines or a limit, or an unknown rule", () => {
    const text = (form: object) => {
      const answer = review(form);
      return "refused" in answer ? answer.refused : "";
    };
    expect(text({ rows: [pass("c1")], findings: [] })).toContain("c2 has no row");
    expect(text({ rows: [pass("c1"), pass("c2"), pass("c7")], findings: [] })).toContain("c7 is not a done-when id");
    expect(text({ rows: [pass("c1"), pass("c1"), pass("c2")], findings: [] })).toContain("more than one row");
    expect(text({ rows: [pass("c1"), { ...pass("c2"), where: [] }], findings: [] })).toContain("nothing in where");
    expect(text({ rows: [pass("c1"), { ...pass("c2"), limit: "except iPad" }], findings: [] })).toContain("a limit is not a pass");
    expect(text({ rows: [pass("c1"), pass("c2")], findings: [{ ...finding, rule: "style" }] })).toContain('rule "style"');
    expect(text({ pass: true })).toContain("does not fit");
  });
});

describe("rubric", () => {
  it("reads rule ids, and falls back to çırak's when a repo's names none", () => {
    expect(rubricOf(DEFAULT_RUBRIC).ids).toEqual(["bug", "tests-prove-it", "no-silent-catch", "no-guess-on-unknown", "smallest-change", "no-secret", "repo-rules"]);
    expect(chooseRubric("# ours\n\n- **no-force-unwrap**: no `!` on optionals\n").ids).toEqual(["no-force-unwrap"]);
    expect(chooseRubric("just prose").ids).toContain("bug");
  });

  it("puts the rubric in the prompt", () => {
    expect(reviewPrompt(pack)).toContain("rule ids: bug, tests-prove-it");
    expect(reviewPrompt(pack)).toContain("`c1 v1` E160B stays a letter");
  });
});
