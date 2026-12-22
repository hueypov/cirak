import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { type Brief, eventOfReview, type ReviewPack, reviewPrompt } from "./review.ts";
import { rubricFor } from "./rubric.ts";

// Review findings on the build for issue #62: advice must never hide a blocking point, never claim a line failed,
// and the brief must not call a stricter-test wish a finding.

const sha = "d".repeat(40);
const none = () => null;
const criteria = criteriaOf(["an expired lease frees the lane", "the comment names the operator", "tests cover both"]);
const brief: Brief = { criteria, decisions: [], rubrics: [rubricFor("code", none)], ruleFiles: ["AGENTS.md"] };
const place = { file: "src/lock.ts", first: 10, last: 12 };
const row = (id: string, grade: "pass" | "fail" = "pass") => ({
  id,
  grade,
  where: grade === "pass" ? [place] : [],
  says: "read the lines and ran the test",
  limit: null,
});
const point = (more: object) => ({
  kind: "code",
  source: "check",
  ref: "tests-prove-it",
  file: null,
  fault: "the test could assert the exact message",
  at: place,
  proof: "the test checks only that a message is printed",
  wants: "the test asserts the whole message",
  seen: "read",
  blocking: false,
  ...more,
});

describe("advice never weakens a real finding", () => {
  it("p1: a duplicate advice entry never cancels a blocking finding, in either order, and a failed line never passes", () => {
    const same = { source: "criterion", ref: "c1", fault: "the lease never expires", proof: "ran it past the lease", wants: "an expired lease frees the lane", seen: "ran" };
    const orders = [
      [point({ ...same, blocking: false }), point({ ...same, blocking: true, breaks: "line" })],
      [point({ ...same, blocking: true, breaks: "line" }), point({ ...same, blocking: false })],
    ];
    for (const [i, findings] of orders.entries()) {
      const form = { rows: [row("c1", "fail"), row("c2"), row("c3")], findings, skipped: [], gaps: [] };
      const answer = eventOfReview(form, sha, brief);
      if ("refused" in answer) continue;
      const event = answer.event;
      expect(event._tag, `order ${i + 1}`).not.toBe("ReviewPassed");
      expect(event._tag, `order ${i + 1}`).toBe("ReviewFailed");
      if (event._tag !== "ReviewFailed") continue;
      expect(event.findings.join("\n"), `order ${i + 1}`).toContain("the lease never expires");
      const c1 = (event.rows ?? []).find((r) => r.id === "c1");
      if (c1 !== undefined) expect(c1.grade, `order ${i + 1}`).toBe("fail");
    }
  });

  it("p4: advice about a passing line does not say that line is not met", () => {
    const form = {
      rows: [row("c1"), row("c2"), row("c3")],
      findings: [point({ source: "criterion", ref: "c3", fault: "the test could also cover a lease of zero", wants: "a test for a zero lease" })],
      skipped: [],
      gaps: [],
    };
    const answer = eventOfReview(form, sha, brief);
    expect("event" in answer).toBe(true);
    if (!("event" in answer)) return;
    const event = answer.event;
    expect(event._tag).toBe("ReviewPassed");
    if (event._tag !== "ReviewPassed") return;
    const advice = event.advice ?? [];
    expect(advice).toHaveLength(1);
    expect(advice[0]).toContain("the test could also cover a lease of zero");
    expect(advice[0]).not.toMatch(/not met/i);
  });
});

const pack = (): ReviewPack =>
  ({
    issue: { number: 3, title: "Free a lane when its lease runs out", body: "body" },
    change: "PR #13",
    head: sha,
    criteria: criteriaOf(["an expired lease frees the lane"]),
    plan: "the plan",
    deviations: [],
    decisions: [],
    checks: ["build"],
    files: [{ path: "src/lock.ts", added: 3, removed: 1, kind: "code" }],
    diff: "+const x = 1\n",
    rules: [],
    rubrics: [rubricFor("code", none)],
    noise: [],
  }) as unknown as ReviewPack;

describe("the brief on stricter tests", () => {
  it("p2: the rendered brief does not call a test that checks less than its Property a finding", () => {
    const text = reviewPrompt(pack()).replace(/\s+/g, " ");
    // The rendered brief already says a stricter test while the behavior is right is advice.
    expect(text).toMatch(/advice/i);
    // It must not also say, without that limit, that the same omission is a finding.
    expect(text).not.toMatch(/If a test does not check what its Property says, that is a finding\./);
  });
});
