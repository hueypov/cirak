import { describe, expect, it } from "vitest";
import { apply, type Event, fold, moverOf, Refused, type Rules, start } from "./lane.ts";

const rules: Rules = { rounds: 3, askBeforeShip: false };
const A = "a".repeat(40);
const B = "b".repeat(40);

const toBuild: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["README has a Scripts section"] },
  { _tag: "Planned", plan: "Edit README.md" },
  { _tag: "PlanApproved" },
];
const toReview: ReadonlyArray<Event> = [...toBuild, { _tag: "Built", pr: 7 }, { _tag: "ChecksPassed", sha: A }];

describe("lane", () => {
  it("keeps the owner's revised done-when lines, and what the review judged", () => {
    const revised = [{ id: "c1", version: 2, text: "x, reworded" }] as const;
    const planned = fold([{ _tag: "Triaged", doneWhen: ["x"] }, { _tag: "Planned", plan: "p", criteria: revised }], rules);
    expect(planned).toMatchObject({ _tag: "AwaitPlanOk", criteria: revised });
    const shipping = fold([...toReview, { _tag: "ReviewPassed", sha: A, judged: [{ id: "c1", version: 1 }] }], rules);
    expect(shipping).toMatchObject({ _tag: "Ship", judged: [{ id: "c1", version: 1 }] });
  });

  it("builds a split plan one task at a time, then opens the PR once", () => {
    const tasks = [
      { title: "a", criteria: ["c1"], files: ["a.ts"] },
      { title: "b", criteria: ["c1"], files: ["b.ts"] },
    ];
    const split: ReadonlyArray<Event> = [
      { _tag: "Triaged", doneWhen: ["x"] },
      { _tag: "Planned", plan: "p", tasks },
      { _tag: "PlanApproved" },
    ];
    const first = fold(split, rules);
    expect(first).toMatchObject({ _tag: "Build", task: 0, brief: { tasks } });
    expect(() => apply(first, { _tag: "Built", pr: 7 }, rules)).toThrow(Refused);
    const second = apply(first, { _tag: "TaskBuilt", deviations: ["one"] }, rules);
    expect(second).toMatchObject({ _tag: "Build", task: 1 });
    expect(() => apply(second, { _tag: "TaskBuilt" }, rules)).toThrow(Refused);
    expect(apply(second, { _tag: "Built", pr: 7, deviations: ["two"] }, rules)).toMatchObject({
      _tag: "Check",
      brief: { deviations: ["one", "two"] },
    });
  });

  it("stays at Check after a clean catch-up, and sends conflicts with main to a fix round", () => {
    const checking = fold([...toBuild, { _tag: "Built", pr: 7 }], rules);
    expect(apply(checking, { _tag: "CaughtUp", sha: A }, rules)).toEqual(checking);
    expect(apply(checking, { _tag: "MainConflicts", files: ["a.ts"] }, rules)).toMatchObject({
      _tag: "Fix",
      round: 1,
      problem: { from: "main", files: ["a.ts"] },
    });
  });

  it("goes back to Check from Ship when the default branch moved", () => {
    const shipping = fold([...toReview, { _tag: "ReviewPassed", sha: A }], rules);
    expect(shipping._tag).toBe("Ship");
    expect(apply(shipping, { _tag: "MainMoved" }, rules)).toMatchObject({ _tag: "Check" });
  });

  it("keeps the builder's deviations, and adds each fixer's", () => {
    const built = fold([...toBuild, { _tag: "Built", pr: 7, deviations: ["a"] }, { _tag: "ChecksFailed", sha: A, output: "red" }], rules);
    expect(built).toMatchObject({ _tag: "Fix", brief: { deviations: ["a"] } });
    expect(apply(built, { _tag: "Fixed", summary: "fixed", deviations: ["b"] }, rules)).toMatchObject({ brief: { deviations: ["a", "b"] } });
    expect(fold([...toBuild, { _tag: "Built", pr: 7 }], rules)).toMatchObject({ brief: { deviations: [] } });
  });

  it("walks the happy path to Done", () => {
    const lane = fold([...toReview, { _tag: "ReviewPassed", sha: A }, { _tag: "Merged", sha: A }], rules);
    expect(lane).toEqual({ _tag: "Done", pr: 7, sha: A });
  });

  it("waits for a person after the plan, and goes back to planning on changes", () => {
    const waiting = fold(toBuild.slice(0, 2), rules);
    expect(waiting._tag).toBe("AwaitPlanOk");
    expect(moverOf(waiting)).toBe("person");
    const again = apply(waiting, { _tag: "PlanChangesAsked", note: "smaller" }, rules);
    expect(again).toMatchObject({ _tag: "Plan", note: "smaller" });
  });

  it("refuses an event the step does not take", () => {
    expect(() => apply(start, { _tag: "Built", pr: 1 }, rules)).toThrow(Refused);
    expect(() => fold([...toBuild, { _tag: "Merged", sha: A }], rules)).toThrow(Refused);
  });

  it("sends a failed review to a fix round, then back through checks", () => {
    const fixing = fold([...toReview, { _tag: "ReviewFailed", sha: A, findings: ["typo"] }], rules);
    expect(fixing).toMatchObject({ _tag: "Fix", round: 1, problem: { from: "review", findings: ["typo"] } });
    expect(apply(fixing, { _tag: "Fixed" }, rules)).toMatchObject({ _tag: "Check", round: 1 });
  });

  it("parks after the last fix round, and resumes into that round", () => {
    const fail = (round: number): ReadonlyArray<Event> => [
      { _tag: "ChecksFailed", sha: A, output: `red ${round}` },
      { _tag: "Fixed" },
    ];
    const events = [...toBuild, { _tag: "Built", pr: 7 } as const, ...fail(1), ...fail(2), ...fail(3)];
    const lane = fold([...events, { _tag: "ChecksFailed", sha: A, output: "red 4" }], rules);
    expect(lane).toMatchObject({ _tag: "Parked", from: { _tag: "Fix", round: 4 } });
    expect(apply(lane, { _tag: "Resumed" }, rules)).toMatchObject({ _tag: "Fix", round: 4 });
  });

  it("resumes into a fresh check when the person fixed what was outside the PR", () => {
    const parked = fold(
      [
        ...toBuild,
        { _tag: "Built", pr: 7 },
        { _tag: "ChecksFailed", sha: A, output: "red" },
        { _tag: "Stuck", reason: "main is red" },
      ],
      rules,
    );
    expect(apply(parked, { _tag: "Resumed", recheck: true }, rules)).toMatchObject({ _tag: "Check", pr: 7, round: 1 });
    expect(() =>
      apply(apply(start, { _tag: "Stuck", reason: "x" }, rules), { _tag: "Resumed", recheck: true }, rules),
    ).toThrow(Refused);
  });

  it("re-checks when the head moved after review", () => {
    expect(fold([...toReview, { _tag: "ReviewPassed", sha: B }], rules)).toMatchObject({ _tag: "Check" });
    const shipping = fold([...toReview, { _tag: "ReviewPassed", sha: A }], rules);
    expect(apply(shipping, { _tag: "HeadMoved", sha: B }, rules)).toMatchObject({ _tag: "Check" });
  });

  it("asks before shipping when the repo says so", () => {
    const lane = fold([...toReview, { _tag: "ReviewPassed", sha: A }], { ...rules, askBeforeShip: true });
    expect(lane._tag).toBe("AwaitShipOk");
  });

  it("parks from any working step when stuck, never from a finished one", () => {
    expect(apply(start, { _tag: "Stuck", reason: "no access" }, rules)).toMatchObject({ _tag: "Parked" });
    const closed = apply(start, { _tag: "NotActionable", reason: "duplicate" }, rules);
    expect(() => apply(closed, { _tag: "Stuck", reason: "x" }, rules)).toThrow(Refused);
  });
});
