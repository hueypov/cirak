import { describe, expect, it } from "vitest";
import { apply, type Event, fold, moverOf, Refused, type Rules, stalled, start } from "./lane.ts";

const rules: Rules = { rounds: 3, askBeforeShip: false, testsFirst: false };
const A = "a".repeat(40);
const B = "b".repeat(40);

const toBuild: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["README has a Scripts section"] },
  { _tag: "Planned", plan: "Edit README.md" },
  { _tag: "PlanApproved" },
];
const toReview: ReadonlyArray<Event> = [...toBuild, { _tag: "Built", pr: 7 }, { _tag: "ChecksPassed", sha: A }];

describe("lane", () => {
  it("waits on the owner's answer when triage asks, then triages again with it", () => {
    const asked = fold([{ _tag: "Asked", question: "Who are the users?" }], rules);
    expect(asked).toEqual({ _tag: "AwaitAnswer", question: "Who are the users?", options: [], answers: [] });
    expect(moverOf(asked)).toBe("person");
    expect(apply(asked, { _tag: "Answered", answer: "Cooks" }, rules)).toEqual({
      _tag: "Triage",
      answers: [{ question: "Who are the users?", answer: "Cooks" }],
    });
    expect(() => apply(asked, { _tag: "Triaged", doneWhen: ["x"] }, rules)).toThrow(Refused);
  });

  it("keeps the owner's revised done-when lines, and what the review judged", () => {
    const revised = [{ id: "c1", version: 2, text: "x, reworded" }] as const;
    const planned = fold([{ _tag: "Triaged", doneWhen: ["x"] }, { _tag: "Planned", plan: "p", criteria: revised }], rules);
    expect(planned).toMatchObject({ _tag: "AwaitPlanOk", criteria: revised });
    const shipping = fold([...toReview, { _tag: "ReviewPassed", sha: A, judged: [{ id: "c1", version: 1 }] }], rules);
    expect(shipping).toMatchObject({ _tag: "Ship", judged: [{ id: "c1", version: 1 }] });
  });

  it("builds, checks and reviews a split plan one task at a time, then reviews every line once more", () => {
    const tasks = [
      { title: "a", criteria: ["c1"], files: ["a.ts"] },
      { title: "b", criteria: ["c2"], files: ["b.ts"] },
    ];
    const split: ReadonlyArray<Event> = [
      { _tag: "Triaged", doneWhen: ["x", "y"] },
      { _tag: "Planned", plan: "p", tasks },
      { _tag: "PlanApproved" },
    ];
    const first = fold(split, rules);
    expect(first).toMatchObject({ _tag: "Build", task: 0, brief: { tasks } });
    expect(() => apply(first, { _tag: "Built", pr: 7 }, rules)).toThrow(Refused);
    const checking = apply(first, { _tag: "TaskBuilt", deviations: ["one"] }, rules);
    expect(checking).toMatchObject({ _tag: "Check", task: 0, pr: null });
    const reviewing = apply(checking, { _tag: "ChecksPassed", sha: A }, rules);
    const failed = apply(reviewing, { _tag: "ReviewFailed", sha: A, findings: ["[bug] a"], found: ["empty is fine"] }, rules);
    expect(failed).toMatchObject({ _tag: "Fix", task: 0, brief: { tasks: [{ criteria: ["c1", "c3"] }, { criteria: ["c2"] }] } });
    const again = apply(apply(failed, { _tag: "Fixed" }, rules), { _tag: "ChecksPassed", sha: B }, rules);
    const second = apply(again, { _tag: "ReviewPassed", sha: B, judged: [{ id: "c1", version: 1 }, { id: "c3", version: 1 }] }, rules);
    expect(second).toMatchObject({ _tag: "Build", task: 1 });
    expect(() => apply(second, { _tag: "TaskBuilt" }, rules)).toThrow(Refused);
    const last = apply(apply(second, { _tag: "Built", deviations: ["two"] }, rules), { _tag: "ChecksPassed", sha: A }, rules);
    expect(last).toMatchObject({ _tag: "Review", task: 1, brief: { deviations: ["one", "two"] } });
    const whole = apply(last, { _tag: "ReviewPassed", sha: A, judged: [{ id: "c2", version: 1 }] }, rules);
    expect(whole).toMatchObject({ _tag: "Review", task: null, sha: A });
    expect(apply(whole, { _tag: "ReviewPassed", sha: A, judged: [] }, rules)).toMatchObject({ _tag: "Publish" });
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

  it("parks when red checks stop getting better, and resumes into that round", () => {
    const fail = (round: number): ReadonlyArray<Event> => [
      { _tag: "ChecksFailed", sha: A, output: `red ${round}` },
      { _tag: "Fixed" },
    ];
    const events = [...toBuild, { _tag: "Built", pr: 7 } as const, ...fail(1), ...fail(2)];
    const lane = fold([...events, { _tag: "ChecksFailed", sha: A, output: "red 3" }], rules);
    expect(lane).toMatchObject({ _tag: "Parked", from: { _tag: "Fix", round: 3 } });
    expect(lane._tag === "Parked" && lane.reason).toContain("stalled: the checks left 1, 1, 1 open");
    expect(apply(lane, { _tag: "Resumed" }, rules)).toMatchObject({ _tag: "Fix", round: 3 });
  });

  it("keeps fixing while the review leaves less open each round, up to the cap", () => {
    const review = (n: number): ReadonlyArray<Event> => [
      { _tag: "ChecksPassed", sha: A },
      { _tag: "ReviewFailed", sha: A, findings: Array.from({ length: n }, (_, i) => `f${i}`) as [string, ...string[]] },
      { _tag: "Fixed" },
    ];
    const going = fold([...toBuild, { _tag: "Built", pr: 7 }, ...review(5), ...review(4), ...review(3)], rules);
    expect(going).toMatchObject({ _tag: "Check", round: 3, opens: [{ from: "review", open: 5 }, { from: "review", open: 4 }, { from: "review", open: 3 }] });
    const capped = fold([...toBuild, { _tag: "Built", pr: 7 }, ...review(5), ...review(4), ...review(3), ...review(2).slice(0, 2)], rules);
    expect(capped).toMatchObject({ _tag: "Parked", reason: "3 fix rounds used and it still fails" });
  });

  it("makes what a review found that no line covers a line of its own, which merge then needs", () => {
    const lane = fold([...toReview, { _tag: "ReviewFailed", sha: A, findings: ["[bug] x — y"], found: ["empty input gives an empty list"] }], rules);
    expect(lane._tag === "Fix" && lane.brief.criteria).toEqual([
      { id: "c1", version: 1, text: "README has a Scripts section" },
      { id: "c2", version: 1, text: "empty input gives an empty list", by: "review" },
    ]);
  });

  it("waits on the owner when a review questions their decision, then goes on as they say", () => {
    const disputes = ["You decided (q1): A → B. The review says: wrong"] as const;
    const asked = fold([...toReview, { _tag: "ReviewPassed", sha: A, judged: [{ id: "c1", version: 1 }], disputes }], rules);
    expect(asked).toMatchObject({ _tag: "AwaitDecision", disputes, then: { _tag: "Ship" } });
    expect(moverOf(asked)).toBe("person");
    expect(apply(asked, { _tag: "DecisionKept" }, rules)).toMatchObject({ _tag: "Ship", pr: 7, sha: A });
    expect(apply(asked, { _tag: "DecisionChanged", note: "use C" }, rules)).toMatchObject({
      _tag: "Fix",
      round: 1,
      problem: { from: "review", findings: ["The owner changed a decision the review questioned: use C"] },
    });
    expect(() => apply(asked, { _tag: "ShipApproved" }, rules)).toThrow(Refused);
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

  it("opens the PR only after checks and review pass, and keeps it for later rounds", () => {
    const local = [...toBuild, { _tag: "Built", summary: "s" }, { _tag: "ChecksPassed", sha: A }] as const;
    expect(fold(local, rules)).toMatchObject({ _tag: "Review", pr: null });
    const publishing = fold([...local, { _tag: "ReviewPassed", sha: A }], rules);
    expect(publishing).toMatchObject({ _tag: "Publish", sha: A });
    expect(() => apply(publishing, { _tag: "Merged", sha: A }, rules)).toThrow(Refused);
    const shipping = apply(publishing, { _tag: "Published", pr: 9 }, rules);
    expect(shipping).toMatchObject({ _tag: "Ship", pr: 9, sha: A });
    const again = apply(shipping, { _tag: "MainMoved" }, rules);
    expect(again).toMatchObject({ _tag: "Check", pr: 9 });
    const parked = apply(publishing, { _tag: "Stuck", reason: "push refused" }, rules);
    expect(apply(parked, { _tag: "Resumed", recheck: true }, rules)).toMatchObject({ _tag: "Check", pr: null });
    expect(apply(publishing, { _tag: "Published", pr: 9 }, { ...rules, askBeforeShip: true })._tag).toBe("AwaitShipOk");
  });

  it("sends red CI on the PR to a fix round, and CI on an old head back to Check", () => {
    const shipping = fold([...toReview, { _tag: "ReviewPassed", sha: A }], rules);
    expect(apply(shipping, { _tag: "CiFailed", sha: A, output: "linux only" }, rules)).toMatchObject({
      _tag: "Fix",
      problem: { from: "ci", output: "linux only" },
      round: 1,
    });
    expect(apply(shipping, { _tag: "CiFailed", sha: B, output: "x" }, rules)).toMatchObject({ _tag: "Check" });
  });

  it("waits for the owner when the merge needs their yes, once per head", () => {
    const shipping = fold([...toReview, { _tag: "ReviewPassed", sha: A }], rules);
    const asked = apply(shipping, { _tag: "MergeAsked", reasons: ["it changes AGENTS.md"] }, rules);
    expect(asked).toMatchObject({ _tag: "AwaitShipOk", reasons: ["it changes AGENTS.md"] });
    const approved = apply(asked, { _tag: "ShipApproved" }, rules);
    expect(approved).toMatchObject({ _tag: "Ship", approved: true });
    expect(approved).not.toHaveProperty("reasons");
    expect(() => apply(approved, { _tag: "MergeAsked", reasons: ["x"] }, rules)).toThrow(Refused);
    const moved = apply(approved, { _tag: "MainMoved" }, rules);
    expect(moved).not.toHaveProperty("approved");
  });

  it("writes and proves the plan's tests before the build, when the repo has a test check", () => {
    const first = { ...rules, testsFirst: true };
    const planned: ReadonlyArray<Event> = [
      { _tag: "Triaged", doneWhen: ["x"] },
      { _tag: "Planned", plan: "p", tests: ["x is parsed"] },
      { _tag: "PlanApproved" },
    ];
    const writing = fold(planned, first);
    expect(writing).toMatchObject({ _tag: "Tests", tries: 0, brief: { tests: { _tag: "Wanted", what: ["x is parsed"] } } });
    expect(moverOf(writing)).toBe("agent");
    const proving = apply(writing, { _tag: "TestsWritten", sha: A, files: ["a.test.ts"] }, first);
    expect(moverOf(proving)).toBe("code");
    expect(apply(proving, { _tag: "TestsProven", failing: "1 failed" }, first)).toMatchObject({
      _tag: "Build",
      task: 0,
      brief: { tests: { _tag: "Proven", sha: A, files: ["a.test.ts"], failing: "1 failed" } },
    });
    const weak = apply(proving, { _tag: "TestsWeak", why: "already passes" }, first);
    expect(weak).toMatchObject({ _tag: "Tests", tries: 1, note: "already passes" });
    const twice = apply(apply(weak, { _tag: "TestsWritten", sha: B, files: ["a.test.ts"] }, first), { _tag: "TestsWeak", why: "still" }, first);
    expect(twice).toMatchObject({ _tag: "Parked", from: { _tag: "Tests", tries: 2 } });
  });

  it("skips tests first with no test check, no tests in the plan, or an old plan", () => {
    const first = { ...rules, testsFirst: true };
    const tested: ReadonlyArray<Event> = [{ _tag: "Triaged", doneWhen: ["x"] }, { _tag: "Planned", plan: "p", tests: ["t"] }, { _tag: "PlanApproved" }];
    expect(fold(tested, rules)).toMatchObject({ _tag: "Build", brief: { tests: { _tag: "None" } } });
    expect(fold(toBuild, first)).toMatchObject({ _tag: "Build" });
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

describe("stalled", () => {
  const review = (...counts: number[]) => counts.map((open) => ({ from: "review" as const, open }));
  it("goes on while the count reaches new lows, and stops after two rounds with none", () => {
    expect(stalled(review(5, 4, 3, 2))).toBe(false);
    expect(stalled(review(3, 3))).toBe(false);
    expect(stalled(review(3, 3, 4))).toBe(true);
    expect(stalled(review(4, 2, 3, 2))).toBe(true);
    expect(stalled(review(4, 2, 3, 1))).toBe(false);
  });

  it("reads each place on its own", () => {
    expect(stalled([...review(3, 2), { from: "checks", open: 1 }, { from: "checks", open: 1 }])).toBe(false);
  });
});

