import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { type Brief, eventOfReview } from "./review.ts";
import { rubricFor } from "./rubric.ts";

// Review finding on #62: a duplicate advice entry must never refuse the form, drop the blocking finding, or drop
// the failed row, in either order.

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
  source: "criterion",
  ref: "c1",
  file: null,
  fault: "the lease never expires",
  at: place,
  proof: "ran it past the lease",
  wants: "an expired lease frees the lane",
  seen: "ran",
  blocking: true,
  ...more,
});

describe("a duplicate advice entry beside a blocking finding", () => {
  for (const [name, findings] of [
    ["advice first", [point({ blocking: false }), point({ blocking: true, breaks: "line" })]],
    ["blocking first", [point({ blocking: true, breaks: "line" }), point({ blocking: false })]],
  ] as const) {
    it(`p4: ${name}: the form is accepted, the review fails, keeps the blocking finding and the failed c1 row`, () => {
      const form = { rows: [row("c1", "fail"), row("c2"), row("c3")], findings, skipped: [], gaps: [] };
      const answer = eventOfReview(form, sha, brief);
      expect("refused" in answer ? answer.refused : null).toBeNull();
      if (!("event" in answer)) throw new Error("no event");
      const event = answer.event;
      expect(event._tag).toBe("ReviewFailed");
      if (event._tag !== "ReviewFailed") throw new Error("not failed");
      expect(event.findings.join("\n")).toContain("the lease never expires");
      const c1 = (event.rows ?? []).find((r) => r.id === "c1");
      expect(c1).toBeDefined();
      expect(c1?.grade).toBe("fail");
    });
  }
});
