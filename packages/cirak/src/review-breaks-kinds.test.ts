import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { apply, type Event, fold, type Lane, type Rules } from "./lane.ts";
import { type Brief, eventOfReview, reviewForm } from "./review.ts";
import { rubricFor } from "./rubric.ts";

// Only three kinds of finding block: a done-when line not met, a normal run that breaks, accepted work lost (issue #93).

const sha = "b".repeat(40);
const lines = ["an expired lease frees the lane", "the comment names the operator", "tests cover both"] as const;
const brief: Brief = { criteria: criteriaOf(lines), decisions: [], rubrics: [rubricFor("code", () => null)], ruleFiles: ["AGENTS.md"] };
const place = { file: "src/lock.ts", first: 10, last: 12 };

const row = (id: string, grade: "pass" | "fail" = "pass") => ({
  id,
  grade,
  where: grade === "pass" ? [place] : [],
  says: "read the lines",
  limit: null,
});

/** A finding the reviewer marks blocking. It has no `breaks` unless the test gives one. */
const point = (more: object) => ({
  kind: "code",
  source: "check",
  ref: "bug",
  file: null,
  fault: "two clocks an hour apart could both take the lease",
  at: place,
  proof: "the code compares the two times directly",
  wants: "the lease allows for clock drift",
  seen: "read",
  blocking: true,
  ...more,
});

const formOf = (rows: ReadonlyArray<object>, findings: ReadonlyArray<object>) => ({ rows, findings, skipped: [], gaps: [] });
const allPass = [row("c1"), row("c2"), row("c3")];

const read = (form: unknown): Event => {
  const answer = eventOfReview(form, sha, brief);
  if (!("event" in answer)) throw new Error(`the form was refused: ${answer.refused}`);
  return answer.event;
};

const rulesWith = (testsFirst: boolean): Rules => ({ rounds: 3, askBeforeShip: false, testsFirst, mutation: false });

/** A lane in Review with the same three done-when lines and PR #12. */
const inReview = (rules: Rules): Extract<Lane, { _tag: "Review" }> => {
  const lane = fold(
    [
      { _tag: "Triaged", doneWhen: lines },
      { _tag: "Planned", plan: "the plan" },
      { _tag: "PlanApproved" },
      { _tag: "Built", pr: 12 },
      { _tag: "ChecksPassed", sha },
    ],
    rules,
  );
  if (lane._tag !== "Review") throw new Error(`Expected Review, got ${lane._tag}`);
  return lane;
};

/** Whether a JSON Schema node takes a value, for the few keywords a small field can use. */
const takes = (schema: unknown, value: unknown): boolean => {
  const s = schema as {
    readonly type?: string | ReadonlyArray<string>;
    readonly enum?: ReadonlyArray<unknown>;
    readonly const?: unknown;
    readonly anyOf?: ReadonlyArray<unknown>;
    readonly oneOf?: ReadonlyArray<unknown>;
  };
  const type = value === null ? "null" : typeof value;
  if (s.type !== undefined && ![s.type].flat().includes(type)) return false;
  if (s.enum !== undefined && !s.enum.includes(value)) return false;
  if ("const" in s && s.const !== value) return false;
  if (s.anyOf !== undefined && !s.anyOf.some((one) => takes(one, value))) return false;
  if (s.oneOf !== undefined && s.oneOf.filter((one) => takes(one, value)).length !== 1) return false;
  return true;
};

describe("the three kinds of finding that block", () => {
  it("p1: blocking findings of all three kinds fail the review, and the lane's done-when lines stay the same", () => {
    const faults = ["the lease never expires", "a second start crashes", "the saved history is deleted"] as const;
    const event = read(
      formOf(
        [row("c1", "fail"), row("c2"), row("c3")],
        [
          point({ source: "criterion", ref: "c1", fault: faults[0], wants: "an expired lease frees the lane", breaks: "line" }),
          point({ fault: faults[1], wants: "a second start works", breaks: "run" }),
          point({ source: "deviation", ref: "the store was rewritten", fault: faults[2], wants: "the saved history is kept", breaks: "work" }),
        ],
      ),
    );
    expect(event._tag).toBe("ReviewFailed");
    if (event._tag !== "ReviewFailed") return;
    expect(event.findings).toHaveLength(3);
    for (const fault of faults) expect(event.findings.filter((f) => f.includes(fault))).toHaveLength(1);

    const rules = rulesWith(false);
    const before = inReview(rules);
    const after = apply(before, event, rules);
    if (after._tag !== "Fix") throw new Error(`Expected Fix, got ${after._tag}`);
    expect(after.brief.criteria).toEqual(before.brief.criteria);
  });

  it("p2: a finding marked blocking that names none of the three kinds is advice, and the review passes", () => {
    const sources = [
      { source: "check", ref: "bug" },
      { source: "rule", ref: "keep files small", file: "AGENTS.md" },
      { source: "criterion", ref: "c3" },
    ];
    // The reviewer says null, or an older form leaves the field out.
    for (const kind of [{ breaks: null }, {}])
      for (const source of sources) {
        const fault = "a rare timing case is not handled";
        const event = read(formOf(allPass, [point({ ...source, ...kind, fault })]));
        expect(event._tag).toBe("ReviewPassed");
        if (event._tag !== "ReviewPassed") return;
        expect(event.advice).toHaveLength(1);
        expect(event.advice?.[0]).toContain(fault);
      }
  });

  it("p3: a failed line whose only finding names none of the three kinds is refused, for want of a finding that blocks", () => {
    const withKind = (kind: object) =>
      eventOfReview(
        formOf([row("c1"), row("c2", "fail"), row("c3")], [point({ source: "criterion", ref: "c2", fault: "the comment has no name in it", ...kind })]),
        sha,
        brief,
      );
    // The same form with a kind holds together, so only the missing kind is refused.
    expect(withKind({ breaks: "line" })).toHaveProperty("event");
    for (const kind of [{ breaks: null }, {}]) {
      const answer = withKind(kind);
      expect(answer).toHaveProperty("refused");
      if (!("refused" in answer)) return;
      expect(answer.refused.split("\n").some((line) => line.includes("c2") && /block/i.test(line))).toBe(true);
    }
  });

  it("p4: the runner's form requires `breaks` on each finding, and takes only line, run, work or null", () => {
    const items = reviewForm.properties.findings.items as unknown as {
      readonly properties: Record<string, unknown>;
      readonly required: ReadonlyArray<string>;
    };
    expect(items.required).toContain("breaks");
    const breaks = items.properties["breaks"];
    expect(breaks).toBeDefined();
    for (const good of ["line", "run", "work", null]) expect(takes(breaks, good), String(good)).toBe(true);
    for (const bad of ["rule", "none", "", true, 1]) expect(takes(breaks, bad), String(bad)).toBe(false);
  });

  it("p5: with tests first, the test writer's step holds only the finding that breaks a normal run", () => {
    const event = read(
      formOf(allPass, [
        point({ fault: "the test could be stricter", wants: "the test checks the whole message", ref: "tests-prove-it", breaks: null }),
        point({ fault: "a second start crashes", wants: "a second start works", breaks: "run" }),
      ]),
    );
    const rules = rulesWith(true);
    const lane = apply(inReview(rules), event, rules);
    expect(lane._tag).toBe("TestFindings");
    if (lane._tag !== "TestFindings") return;
    expect(lane.fixing.problem.findings).toHaveLength(1);
    expect(lane.fixing.problem.findings[0]).toContain("a second start crashes");
  });
});
