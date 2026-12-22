import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { type Brief, eventOfReview, type Form, formProblems, reviewForm } from "./review.ts";
import { rubricFor } from "./rubric.ts";

// A reviewer may mark a point as advice (`blocking: false`). Only blocking points fail a review (issue #62).

const sha = "b".repeat(40);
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

describe("advice from the reviewer", () => {
  it("p1: a review whose only points are non-blocking 'tests could be stricter' points passes and keeps them, in order, as advice", () => {
    const form = {
      rows: [row("c1"), row("c2"), row("c3")],
      findings: [
        point({ fault: "the test could assert the exact message", wants: "the test asserts the whole message" }),
        point({ fault: "the test could be stricter about the lease time", wants: "the test pins the lease time" }),
      ],
      skipped: [],
      gaps: [],
    };
    const answer = eventOfReview(form, sha, brief);
    expect("event" in answer).toBe(true);
    if (!("event" in answer)) return;
    const event = answer.event;
    expect(event._tag).toBe("ReviewPassed");
    if (event._tag !== "ReviewPassed") return;
    expect(event.sha).toBe(sha);
    const advice = event.advice ?? [];
    expect(advice).toHaveLength(2);
    expect(advice[0]).toContain("the test could assert the exact message");
    expect(advice[1]).toContain("the test could be stricter about the lease time");
  });

  it("p2: one blocking and one non-blocking point fail the review with the blocking one as the finding, the other as advice, and no done-when line from the advice", () => {
    const form = {
      rows: [row("c1"), row("c2"), row("c3")],
      findings: [
        point({ ref: "bug", fault: "the lease never expires", proof: "ran it past the lease", wants: "an expired lease frees the lane at once", seen: "ran", blocking: true, breaks: "run" }),
        point({ fault: "wording of the error", proof: "the error says 'took it over'", wants: "the error reads more plainly", blocking: false }),
      ],
      skipped: [],
      gaps: [],
    };
    const answer = eventOfReview(form, sha, brief);
    expect("event" in answer).toBe(true);
    if (!("event" in answer)) return;
    const event = answer.event;
    expect(event._tag).toBe("ReviewFailed");
    if (event._tag !== "ReviewFailed") return;
    expect(event.findings).toHaveLength(1);
    expect(event.findings[0]).toContain("the lease never expires");
    expect(event.findings.join("\n")).not.toContain("wording of the error");
    const advice = event.advice ?? [];
    expect(advice).toHaveLength(1);
    expect(advice[0]).toContain("wording of the error");
    expect(event.found ?? []).not.toContain("the error reads more plainly");
    expect((event.found ?? []).join("\n")).not.toContain("reads more plainly");
  });

  it("p3: a passing row with a non-blocking point from its own line is accepted", () => {
    const form = {
      rows: [row("c1"), row("c2"), row("c3")],
      findings: [point({ source: "criterion", ref: "c3", fault: "the test could also cover a lease of zero", wants: "a test for a zero lease" })],
      skipped: [],
      gaps: [],
    } as unknown as Form;
    expect(formProblems(form, brief)).toEqual([]);
  });

  it("p4: a failed row whose only point is non-blocking is refused, saying it needs a blocking finding", () => {
    const form = {
      rows: [row("c1"), row("c2", "fail"), row("c3")],
      findings: [point({ source: "criterion", ref: "c2", fault: "the comment does not name the operator", wants: "the comment names the operator", blocking: false })],
      skipped: [],
      gaps: [],
    } as unknown as Form;
    const problems = formProblems(form, brief);
    const aboutC2 = problems.filter((p) => p.includes("c2"));
    expect(aboutC2.length).toBeGreaterThan(0);
    expect(aboutC2.some((p) => /block/i.test(p))).toBe(true);
  });

  it("p7: the runner's JSON Schema requires a boolean blocking on each finding", () => {
    const items = reviewForm.properties.findings.items as unknown as {
      readonly properties: Record<string, unknown>;
      readonly required: ReadonlyArray<string>;
    };
    expect(items.properties.blocking).toEqual({ type: "boolean" });
    expect(items.required).toContain("blocking");
  });
});
