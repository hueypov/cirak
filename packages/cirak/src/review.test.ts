import { describe, expect, it } from "vitest";
import { criteriaOf, withFound } from "./criteria.ts";
import { type Brief, decisionsOf, eventOfReview, gateReview, MAX_DIFF, type ReviewPack, reviewPrompt, ruleOf } from "./review.ts";
import { checksOf, DEFAULT_RUBRICS, kindOf, kindsOf, rubricFor } from "./rubric.ts";

const sha = "a".repeat(40);
const none = () => null;
const pack: ReviewPack = {
  issue: { number: 3, title: "Clean up OCR text", body: "body" },
  change: "PR #13",
  head: sha,
  criteria: criteriaOf(["E160B stays a letter"]),
  plan: "the plan",
  deviations: ["used a regex, not a parser: simpler"],
  decisions: [{ id: "q1", ask: "Keep the old format?", answer: "No, drop it." }],
  checks: ["build"],
  files: [{ path: "a.swift", added: 3, removed: 1, kind: "code" }],
  diff: "+let x = 1\n",
  rules: [{ file: "AGENTS.md", text: "Use ``` fences ```" }],
  rubrics: [rubricFor("code", none)],
  noise: [],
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
    expect(text.indexOf("# What the builder declared")).toBeLessThan(text.indexOf("# The diff"));
    expect(reviewPrompt({ ...pack, deviations: [] })).toContain("Nowhere, it says.");
  });

  it("hands over everything code read, and nothing in a file can close its fence", () => {
    const text = reviewPrompt(pack);
    for (const part of ["E160B stays a letter", "the plan", "a.swift (+3 -1, code)", "+let x = 1", "### AGENTS.md", "q1: Keep the old format?"])
      expect(text).toContain(part);
    expect(text).toContain("````\nUse ``` fences ```\n````");
  });

  it("gives one rubric per kind of file the change touches", () => {
    const text = reviewPrompt({ ...pack, rubrics: [rubricFor("code", none), rubricFor("doc", none)] });
    expect(text).toContain("## Rubric for code files (checks: bug, tests-prove-it");
    expect(text).toContain("## Rubric for doc files (checks: says-what-the-code-does");
    expect(text).not.toContain("Rubric for skill files");
  });
});

describe("eventOfReview", () => {
  const criteria = criteriaOf(["E160B stays a letter", "tests cover it"]);
  const brief: Brief = { criteria, decisions: pack.decisions, rubrics: [rubricFor("code", none)], ruleFiles: ["AGENTS.md"] };
  const place = { file: "a.swift", first: 4, last: 4 };
  const pass = (id: string) => ({ id, grade: "pass", where: [place], says: "the regex keeps it; test keepsE160B", limit: null });
  const found = (source: string, ref: string, more: object = {}) => ({
    kind: "code",
    source,
    ref,
    file: null,
    fault: "eats B",
    at: place,
    proof: "ran it on E160B",
    wants: "E160B keeps its B",
    seen: "ran",
    blocking: true,
    breaks: source === "criterion" ? "line" : source === "decision" ? null : "run",
    ...more,
  });
  const review = (form: object) => eventOfReview(form, sha, brief);
  const refused = (form: object) => {
    const answer = review({ findings: [], skipped: [], ...form });
    return "refused" in answer ? answer.refused : "";
  };

  it("passes when every row passes and nothing is found, at each line's version", () => {
    expect(review({ rows: [pass("c1"), pass("c2")], findings: [], skipped: [] })).toEqual({
      event: { _tag: "ReviewPassed", sha, judged: [{ id: "c1", version: 1 }, { id: "c2", version: 1 }] },
    });
  });

  it("fails on a failed row, keeps every row's grade, and adds no done-when line for a finding no line covers", () => {
    const answer = review({
      rows: [pass("c1"), { ...pass("c2"), grade: "fail", where: [] }],
      findings: [found("criterion", "c2", { at: null, fault: "no test", wants: "a test fails without the change" }), found("check", "bug")],
      skipped: [{ what: "the iPad layout", why: "no simulator" }],
    });
    expect(answer).toEqual({
      event: {
        _tag: "ReviewFailed",
        sha,
        findings: [
          "c2 not met — no test — shows: ran it on E160B (ran) — wants: a test fails without the change",
          "[bug] a.swift:4 — eats B — shows: ran it on E160B (ran) — wants: E160B keeps its B",
        ],
        // The line not met is marked "line", the bug "run": only the bug breaks a normal run.
        breaks: [false, true],
        rows: [
          { id: "c1", version: 1, grade: "pass" },
          { id: "c2", version: 1, grade: "fail" },
        ],
        skipped: ["the iPad layout — no simulator"],
        raised: [
          {
            id: expect.stringMatching(/^code-[0-9a-f]{8}$/),
            kind: "code",
            from: { source: "criterion", id: "c2" },
            file: null,
            fault: "no test",
            text: "c2 not met — no test — shows: ran it on E160B (ran) — wants: a test fails without the change",
            role: "blocks",
          },
          {
            id: expect.stringMatching(/^code-[0-9a-f]{8}$/),
            kind: "code",
            from: { source: "check", name: "bug" },
            file: "a.swift",
            fault: "eats B",
            text: "[bug] a.swift:4 — eats B — shows: ran it on E160B (ran) — wants: E160B keeps its B",
            role: "blocks",
          },
        ],
      },
    });
  });

  it("stops for the owner when a row could not be seen and nothing else is wrong", () => {
    expect(review({ rows: [pass("c1"), { ...pass("c2"), grade: "unseen", where: [], says: "needs a device" }], findings: [], skipped: [] })).toMatchObject({
      event: { _tag: "Stuck" },
    });
  });

  it("fails nothing on a finding against a decision, and hands the owner both sides", () => {
    const answer = review({ rows: [pass("c1"), pass("c2")], findings: [found("decision", "q1", { at: null })], skipped: [] });
    expect(answer).toMatchObject({ event: { _tag: "ReviewPassed", disputes: [expect.stringContaining("You decided (q1): Keep the old format? → No, drop it.")] } });
  });

  it("refuses a form that does not hold together", () => {
    expect(refused({ rows: [pass("c1")] })).toContain("c2 has no row");
    expect(refused({ rows: [pass("c1"), pass("c2"), pass("c7")] })).toContain("c7 is not a done-when id");
    expect(refused({ rows: [pass("c1"), pass("c1"), pass("c2")] })).toContain("c1 has 2 rows");
    expect(refused({ rows: [pass("c1"), { ...pass("c2"), where: [] }] })).toContain("nothing in where");
    expect(refused({ rows: [pass("c1"), { ...pass("c2"), limit: "except iPad" }] })).toContain("A limit is never a pass");
    expect(refused({ rows: [pass("c1"), { ...pass("c2"), grade: "fail" }] })).toContain("needs a finding that blocks");
    expect(refused({ rows: [pass("c1"), pass("c2")], findings: [found("criterion", "c2")] })).toContain("graded pass, and a finding comes from it");
    expect(refused({ rows: [pass("c1"), pass("c2")], findings: [found("check", "style")] })).toContain('check "style"');
    expect(refused({ rows: [pass("c1"), pass("c2")], findings: [found("check", "plain-words", { kind: "doc" })] })).toContain("owes only code");
    expect(refused({ rows: [pass("c1"), pass("c2")], findings: [found("rule", "no x", { file: "CLAUDE.md" })] })).toContain("not one of the repo's rule files");
    expect(refused({ rows: [pass("c1"), pass("c2")], findings: [found("decision", "q9")] })).toContain('decision "q9"');
    expect(refused({ rows: [pass("c1"), { ...pass("c2"), where: [{ file: "a", first: 5, last: 2 }] }] })).toContain("not lines");
    expect(refused({ pass: true })).toContain("does not fit");
  });
});

describe("review-made criteria", () => {
  it("adds what a finding wants as a line of its own, under the next id, and never twice", () => {
    const criteria = criteriaOf(["one"]);
    const once = withFound(criteria, ["E160B keeps its B."]);
    expect(once).toEqual([...criteria, { id: "c2", version: 1, text: "E160B keeps its B", by: "review" }]);
    expect(withFound(once, ["E160B  keeps its B", "no crash on empty"]).map((c) => c.id)).toEqual(["c1", "c2", "c3"]);
  });
});

describe("rubrics", () => {
  it("reads each file's kind as tea does", () => {
    expect(kindOf("src/a.ts")).toBe("code");
    expect(kindOf("docs/runs.md")).toBe("doc");
    expect(kindOf("skills/cirak/SKILL.md")).toBe("skill");
    expect(kindOf(".claude/agents/x.md")).toBe("skill");
    expect(kindsOf(["README.md", "a.ts"])).toEqual(["code", "doc"]);
  });

  it("uses the repo's own rubric when it names a check, else çırak's", () => {
    expect(checksOf(DEFAULT_RUBRICS.code)).toEqual(["bug", "tests-prove-it", "no-silent-catch", "no-guess-on-unknown", "smallest-change", "no-secret"]);
    const own = (file: string) => (file === ".cirak/rubric.md" ? "# ours\n\n- **no-force-unwrap**: no `!`\n" : null);
    expect(rubricFor("code", own)).toMatchObject({ ids: ["no-force-unwrap"], own: ".cirak/rubric.md" });
    expect(rubricFor("code", () => "just prose")).toMatchObject({ ids: expect.arrayContaining(["bug"]), own: null });
    expect(rubricFor("skill", none).ids).toEqual(["one-reading", "says-when", "no-hidden-power", "no-secret"]);
  });

  it("reads a finding's check back, and none from any other kind of finding", () => {
    expect(ruleOf("[no-silent-catch] a.ts:4 — w — shows: p — wants: y")).toBe("no-silent-catch");
    expect(ruleOf("c2 not met — no test")).toBeNull();
    expect(ruleOf("deviation (regex) — w")).toBeNull();
  });
});

describe("decisionsOf", () => {
  it("numbers the owner's answers in the order asked", () => {
    expect(
      decisionsOf([
        { _tag: "Asked", question: "A or B?" },
        { _tag: "Answered", answer: "A" },
        { _tag: "Asked", question: "Now?" },
        { _tag: "Answered", answer: "later" },
      ]),
    ).toEqual([
      { id: "q1", ask: "A or B?", answer: "A" },
      { id: "q2", ask: "Now?", answer: "later" },
    ]);
  });
});
