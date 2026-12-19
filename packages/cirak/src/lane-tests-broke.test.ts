import { describe, expect, it } from "vitest";
import { apply, type Event, fold, type Lane, type Rules, TESTS_TRIES } from "./lane.ts";

// Tests first and mutation on.
const rules: Rules = { rounds: 3, askBeforeShip: false, testsFirst: true, mutation: true };
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);

const TDZ = "ReferenceError: Cannot access 'posted' before initialization";
const SYNTAX = "SyntaxError: Unexpected token '}' in x.test.ts:12";

const p1 = { id: "p1", when: "a post is made", result: "it is posted", why: "else nothing posts", behavior: "new" as const, code: [] };
const p2 = { id: "p2", when: "a post is made twice", result: "it is posted once", why: "else it posts twice", behavior: "new" as const, code: [] };

// Plan approved with two new Properties: the lane is at Tests.
const toTests: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once", properties: [p1, p2] },
  { _tag: "PlanApproved" },
];

const broke = (sha: string, output: string): Event => ({ _tag: "TestsBroke", sha, files: ["x.test.ts"], output }) as unknown as Event;

const mutatedClean = (sha: string): Event => ({ _tag: "Mutated", sha, found: 0, ran: 0, killed: 0, compileErrors: 0, known: 0, survived: [] });

// Tests written, built on PR 7, checks passed, mutation clean, one failed review: at TestFindings.
const toFindings: ReadonlyArray<Event> = [
  ...toTests,
  { _tag: "TestsWritten", sha: A, files: ["x.test.ts"], checked: [{ property: "p1", result: "red" }] },
  { _tag: "Built", pr: 7 },
  { _tag: "ChecksPassed", sha: B },
  mutatedClean(B),
  { _tag: "ReviewFailed", sha: B, findings: ["[bug] posts twice — the guard is missing"] },
];

const redoNote = (lane: Lane): string => {
  if ((lane._tag !== "Tests" && lane._tag !== "TestFindings") || lane.redo === null) throw new Error(`expected a writer step with a redo, got ${JSON.stringify(lane)}`);
  return lane.redo.note;
};

// Crash once more than the try limit allows: the lane parks.
const crashedPastLimit = (): Lane => {
  let lane = fold(toTests, rules);
  for (let i = 0; i < TESTS_TRIES; i++) lane = apply(lane, broke(C, TDZ), rules);
  return apply(lane, broke(D, SYNTAX), rules);
};

describe("a writer's broken test goes back to the writer before the lane parks", () => {
  it("p1: the first report that the writer's tests crashed on load keeps the lane at Tests, with the error in the redo note", () => {
    const atTests = fold(toTests, rules);
    expect(atTests._tag).toBe("Tests");
    const after = apply(atTests, broke(C, TDZ), rules);
    expect(after._tag).toBe("Tests");
    expect(redoNote(after)).toContain(TDZ);
    // The second draft loads and is red as meant: the lane goes on to Build.
    const built = apply(after, { _tag: "TestsWritten", sha: D, files: ["x.test.ts"], checked: [{ property: "p1", result: "red" }] }, rules);
    expect(built._tag).toBe("Build");
  });

  it("p2: a second crash in a row after one send-back parks the lane, with the error in the reason", () => {
    const once = apply(fold(toTests, rules), broke(C, TDZ), rules);
    expect(once._tag).toBe("Tests");
    const twice = apply(once, broke(D, TDZ), rules);
    expect(twice._tag).toBe("Parked");
    if (twice._tag !== "Parked") return;
    expect(twice.reason).toContain(TDZ);
  });

  it("p3: resuming a lane parked on crashed tests gives the writer the last error and one more try, then parks again", () => {
    const parked = crashedPastLimit();
    expect(parked._tag).toBe("Parked");
    const resumed = apply(parked, { _tag: "Resumed" }, rules);
    expect(resumed._tag).toBe("Tests");
    expect(redoNote(resumed)).toContain(SYNTAX);
    const again = apply(resumed, broke(C, TDZ), rules);
    expect(again._tag).toBe("Parked");
    if (again._tag !== "Parked") return;
    expect(again.reason).toContain(TDZ);
  });

  it("p4: the first crash of the writer's tests for a review's findings keeps the lane at TestFindings, with the error in the redo note", () => {
    const atFindings = fold(toFindings, rules);
    expect(atFindings._tag).toBe("TestFindings");
    const after = apply(atFindings, broke(C, TDZ), rules);
    expect(after._tag).toBe("TestFindings");
    expect(redoNote(after)).toContain(TDZ);
    if (after._tag !== "TestFindings" || atFindings._tag !== "TestFindings") return;
    expect(after.fixing).toEqual(atFindings.fixing);
  });
});
