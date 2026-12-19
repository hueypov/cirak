import { describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { rulesOf } from "./config.ts";
import { criteriaOf } from "./criteria.ts";
import { apply, type Event, fold } from "./lane.ts";
import { type Brief, eventOfReview } from "./review.ts";
import { rubricFor } from "./rubric.ts";

// Owner decision, review round 3: a point against a decision with `blocking: false` is advice. It never goes to
// `disputes` and never pauses the lane at AwaitDecision. Only a blocking point against a decision is a dispute.

const SHA = "a".repeat(40);
const none = () => null;
const config = {
  rounds: 3,
  ship: { ask: false },
  tests: { run: null },
  mutation: { on: false },
  checks: [],
} as unknown as Config;
const rules = rulesOf(config);
const lines = ["the parser keeps every line", "the label follows the step"] as const;
const start: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: lines },
  { _tag: "Planned", plan: "the plan" },
  { _tag: "PlanApproved" },
  { _tag: "Built", pr: 12 } as Event,
  { _tag: "ChecksPassed", sha: SHA },
];
const brief: Brief = {
  criteria: criteriaOf(lines),
  decisions: [{ id: "q1", ask: "Which label name?", answer: "Use step names." }],
  rubrics: [rubricFor("code", none)],
  ruleFiles: ["AGENTS.md"],
};
const place = { file: "src/label.ts", first: 3, last: 5 };
const row = (id: string) => ({ id, grade: "pass", where: [place], says: "read the lines and ran the test", limit: null });
const onDecision = (blocking: boolean, fault: string) => ({
  kind: "code",
  source: "decision",
  ref: "q1",
  file: null,
  fault,
  at: place,
  proof: "read the label code",
  wants: "clearer wording",
  seen: "read",
  blocking,
});

describe("advice on a decision", () => {
  it("a non-blocking point on a decision is advice and the lane does not wait on the owner", () => {
    const lane = fold(start, rules);
    expect(lane._tag).toBe("Review");
    const nit = "the label wording could match the step name more closely";
    const answer = eventOfReview({ rows: [row("c1"), row("c2")], findings: [onDecision(false, nit)], skipped: [], gaps: [] }, SHA, brief);
    expect("event" in answer).toBe(true);
    if (!("event" in answer)) return;
    const event = answer.event;
    expect(event._tag).toBe("ReviewPassed");
    if (event._tag !== "ReviewPassed") return;
    expect(event.disputes ?? []).toEqual([]);
    expect((event.advice ?? []).join("\n")).toContain(nit);
    const after = apply(lane, { ...event, base: "e".repeat(40) } as Event, rules);
    expect(after._tag).not.toBe("AwaitDecision");

    // A real challenge to the decision still reaches the owner.
    const challenge = "step names break the old labels";
    const against = eventOfReview({ rows: [row("c1"), row("c2")], findings: [onDecision(true, challenge)], skipped: [], gaps: [] }, SHA, brief);
    expect("event" in against).toBe(true);
    if (!("event" in against)) return;
    expect((against.event as { disputes?: ReadonlyArray<string> }).disputes?.join("\n") ?? "").toContain(challenge);
    expect(apply(lane, { ...against.event, base: "e".repeat(40) } as Event, rules)._tag).toBe("AwaitDecision");
  });
});
