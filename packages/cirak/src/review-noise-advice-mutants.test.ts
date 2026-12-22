import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import type { Event } from "./lane.ts";
import { noiseOf, type Rating } from "./ratings.ts";
import { type Brief, eventOfReview, type Form, formProblems, type ReviewPack, reviewPrompt } from "./review.ts";
import { rubricFor } from "./rubric.ts";

// Issue #62: noise ratings that point at nothing give nothing; noise points are listed one per line;
// a finding is read with its words trimmed, so a point written twice is kept once.

const sha = "d".repeat(40);
const none = () => null;
const a = "[bug] src/lock.ts:10 — the lease never expires — shows: ran it — wants: an expired lease frees the lane";
const b = "[tests-prove-it] src/lock.ts:20 — the test could assert the exact message — shows: read it — wants: the whole message";
const noise = (issue: number, at: number, finding: number): Rating => ({ issue, at, finding, rule: "bug", as: "noise" });

describe("noiseOf, for ratings that point at no point", () => {
  it("a rating of a review event the lane does not have gives nothing", () => {
    const events = [{ _tag: "ReviewFailed", sha, findings: [a] }] as unknown as ReadonlyArray<Event>;
    expect(noiseOf(3, events, [noise(3, 5, 1)])).toEqual([]);
  });

  it("a rating past the last finding of a failed review with no advice gives nothing", () => {
    const events = [{ _tag: "ReviewFailed", sha, findings: [a] }] as unknown as ReadonlyArray<Event>;
    expect(noiseOf(3, events, [noise(3, 1, 2)])).toEqual([]);
  });

  it("a rating of a passed review with no advice gives nothing", () => {
    const events = [{ _tag: "ReviewPassed", sha, judged: [] }] as unknown as ReadonlyArray<Event>;
    expect(noiseOf(3, events, [noise(3, 1, 1)])).toEqual([]);
  });

  it("a rating of an event that is not a review gives nothing", () => {
    const events = [{ _tag: "ChecksPassed", sha }] as unknown as ReadonlyArray<Event>;
    expect(noiseOf(3, events, [noise(3, 1, 1)])).toEqual([]);
  });
});

const pack = (noise: ReadonlyArray<string>): ReviewPack =>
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
    noise,
  }) as ReviewPack;

describe("the noise slot in the review prompt", () => {
  it("lists each noise point on a line of its own", () => {
    const lines = reviewPrompt(pack([a, b])).split("\n");
    expect(lines.some((l) => l.includes(a))).toBe(true);
    expect(lines.some((l) => l.includes(b))).toBe(true);
    expect(lines.some((l) => l.includes(a) && l.includes(b))).toBe(false);
  });
});

const criteria = criteriaOf(["an expired lease frees the lane", "the comment names the operator"]);
const brief: Brief = { criteria, decisions: [], rubrics: [rubricFor("code", none)], ruleFiles: ["AGENTS.md"] };
const place = { file: "src/lock.ts", first: 10, last: 12 };
const row = (id: string, grade: "pass" | "fail" = "pass") => ({ id, grade, where: grade === "pass" ? [place] : [], says: "read the lines", limit: null });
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

describe("a finding's words, trimmed", () => {
  it("a failed row backed by a blocking finding whose ref has spaces round it is accepted", () => {
    const form = {
      rows: [row("c1"), row("c2", "fail")],
      findings: [point({ source: "criterion", ref: " c2 ", fault: "the comment does not name the operator", wants: "the comment names the operator", blocking: true, breaks: "line" })],
      skipped: [],
      gaps: [],
    } as unknown as Form;
    expect(formProblems(form, brief)).toEqual([]);
  });

  it("the same advice written twice, once with a trailing space, is kept once", () => {
    const form = {
      rows: [row("c1"), row("c2")],
      findings: [point({ fault: "the test could assert the exact message" }), point({ fault: "the test could assert the exact message " })],
      skipped: [],
      gaps: [],
    };
    const answer = eventOfReview(form, sha, brief);
    expect("event" in answer).toBe(true);
    if (!("event" in answer)) return;
    expect(answer.event._tag).toBe("ReviewPassed");
    if (answer.event._tag !== "ReviewPassed") return;
    expect(answer.event.advice ?? []).toHaveLength(1);
  });

  it("two blocking findings that want the same thing, one with spaces round it, are both kept and add no done-when line", () => {
    const form = {
      rows: [row("c1"), row("c2")],
      findings: [
        point({ ref: "bug", fault: "the lease never expires", wants: "an expired lease frees the lane at once", blocking: true, breaks: "run" }),
        point({ ref: "bug", fault: "the lease timer is never started", wants: " an expired lease frees the lane at once ", blocking: true, breaks: "run" }),
      ],
      skipped: [],
      gaps: [],
    };
    const answer = eventOfReview(form, sha, brief);
    expect("event" in answer).toBe(true);
    if (!("event" in answer)) return;
    expect(answer.event._tag).toBe("ReviewFailed");
    if (answer.event._tag !== "ReviewFailed") return;
    expect(answer.event.findings).toHaveLength(2);
    for (const f of answer.event.findings) expect(f.endsWith("wants: an expired lease frees the lane at once")).toBe(true);
    expect(answer.event).not.toHaveProperty("found");
  });
});
