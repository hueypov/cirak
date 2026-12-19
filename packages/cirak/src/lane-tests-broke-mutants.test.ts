import { describe, expect, it } from "vitest";
import { apply, type Event, fold, type Lane, type Rules } from "./lane.ts";
import { commentOf } from "./work.ts";

const rules: Rules = { rounds: 3, askBeforeShip: false, testsFirst: true, mutation: true };
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

const TDZ = "ReferenceError: Cannot access 'posted' before initialization";

const p1 = { id: "p1", when: "a post is made", result: "it is posted", why: "else nothing posts", behavior: "new" as const, code: [] };
const p2 = { id: "p2", when: "a post is made twice", result: "it is posted once", why: "else it posts twice", behavior: "new" as const, code: [] };

const toTests: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once", properties: [p1, p2] },
  { _tag: "PlanApproved" },
];

const broke = (sha: string, files: ReadonlyArray<string>, output: string): Event =>
  ({ _tag: "TestsBroke", sha, files, output }) as unknown as Event;

const found = [{ property: "p1", for: "fails_on_base" }];

const writtenWithSurprise = (sha: string): Event =>
  ({ _tag: "TestsWritten", sha, files: ["x.test.ts"], checked: [{ property: "p1", result: "red" }], found }) as unknown as Event;

const mutatedClean = (sha: string): Event => ({ _tag: "Mutated", sha, found: 0, ran: 0, killed: 0, compileErrors: 0, known: 0, survived: [] });

const toFindings: ReadonlyArray<Event> = [
  ...toTests,
  { _tag: "TestsWritten", sha: A, files: ["x.test.ts"], checked: [{ property: "p1", result: "red" }] },
  { _tag: "Built", pr: 7 },
  { _tag: "ChecksPassed", sha: B },
  mutatedClean(B),
  { _tag: "ReviewFailed", sha: B, findings: ["[bug] posts twice — the guard is missing"] },
];

const redoOf = (lane: Lane) => {
  if ((lane._tag !== "Tests" && lane._tag !== "TestFindings") || lane.redo === null) throw new Error(`expected a writer step with a redo, got ${JSON.stringify(lane)}`);
  return lane.redo;
};

describe("a writer's broken tests: the send-back and the owner's step", () => {
  it("the send-back names the broken files, so the writer gets its last text of each", () => {
    const after = apply(fold(toTests, rules), broke(C, ["x.test.ts", "y.test.ts"], TDZ), rules);
    expect(redoOf(after).files).toEqual(["x.test.ts", "y.test.ts"]);
    expect(redoOf(after).sha).toBe(C);
  });

  it("the comment for a broken run shows the run's error text", () => {
    const lane = fold(toTests, rules);
    expect(commentOf(broke(C, ["x.test.ts"], TDZ), lane)).toContain(TDZ);
  });

  it("while the owner weighs the tests written first, an event that is not ok or redo is refused", () => {
    const waiting = apply(fold(toTests, rules), writtenWithSurprise(C), rules);
    expect(waiting._tag).toBe("AwaitTestsOk");
    expect(() => apply(waiting, broke(C, ["x.test.ts"], TDZ), rules)).toThrow();
    expect(() => apply(waiting, { _tag: "ChecksPassed", sha: C }, rules)).toThrow();
  });

  it("while the owner weighs the tests for a review's findings, an event that is not ok or redo is refused", () => {
    const atFindings = fold(toFindings, rules);
    expect(atFindings._tag).toBe("TestFindings");
    const waiting = apply(atFindings, writtenWithSurprise(C), rules);
    expect(waiting._tag).toBe("AwaitTestsOk");
    expect(() => apply(waiting, broke(C, ["x.test.ts"], TDZ), rules)).toThrow();
    expect(() => apply(waiting, { _tag: "ChecksPassed", sha: C }, rules)).toThrow();
  });
});
