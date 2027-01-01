import { describe, expect, it } from "vitest";
import { apply, type Event, fold, moverOf, Refused, type Rules, stalled, start } from "./lane.ts";

const rules: Rules = { rounds: 3, askBeforeShip: false, testsFirst: false, mutation: false };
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

  it("parks when the builder changed nothing, and goes on with the work as it is on the owner's word (tea's no_change)", () => {
    const tasks = [
      { title: "a", criteria: ["c1"], files: ["a.ts"] },
      { title: "b", criteria: ["c2"], files: ["b.ts"] },
    ];
    const first = fold([{ _tag: "Triaged", doneWhen: ["x", "y"] }, { _tag: "Planned", plan: "p", tasks }, { _tag: "PlanApproved" }], rules);
    const parked = apply(first, { _tag: "BuiltNothing", says: "task a is already built" }, rules);
    expect(parked).toMatchObject({ _tag: "Parked", goOn: true, from: { _tag: "Build", task: 0 } });
    expect(moverOf(parked)).toBe("person");
    expect(apply(parked, { _tag: "WentOn" }, rules)).toMatchObject({ _tag: "Check", task: 0, pr: null });
    expect(apply(parked, { _tag: "Resumed" }, rules)).toMatchObject({ _tag: "Build", task: 0 });
    // The last build goes on as Built: its checks, then the review over every line it judges.
    const one = fold(toBuild, rules);
    const lastParked = apply(one, { _tag: "BuiltNothing", says: "done already" }, rules);
    expect(apply(lastParked, { _tag: "WentOn" }, rules)).toMatchObject({ _tag: "Check", pr: null, task: null });
    // No going on from a park that is not about an empty build.
    expect(() => apply(apply(one, { _tag: "Stuck", reason: "x" }, rules), { _tag: "WentOn" }, rules)).toThrow(Refused);
    expect(() => apply(fold(toReview, rules), { _tag: "BuiltNothing", says: "x" }, rules)).toThrow(Refused);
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
    expect(capped).toMatchObject({ _tag: "Parked", reason: "rounds spent: the build and 3 fixes, and it still fails.", stop: { mergeable: true, sha: A } });
  });

  it("still reads a resume on the ledger as one more round once the rounds are spent, as older lanes have it", () => {
    const review = (n: number): ReadonlyArray<Event> => [
      { _tag: "ChecksPassed", sha: A },
      { _tag: "ReviewFailed", sha: A, findings: Array.from({ length: n }, (_, i) => `f${i}`) as [string, ...string[]] },
      { _tag: "Fixed" },
    ];
    const spent = [...toBuild, { _tag: "Built", pr: 7 } as const, ...review(5), ...review(4), ...review(3), ...review(2).slice(0, 2)];
    const again = fold([...spent, { _tag: "Resumed" }], rules);
    expect(again).toMatchObject({ _tag: "Fix", round: 4 });
    const parked = fold([...spent, { _tag: "Resumed" }, { _tag: "Fixed" }, ...review(1).slice(0, 2)], rules);
    expect(parked).toMatchObject({ _tag: "Parked", from: { _tag: "Fix", round: 5 } });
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

  const p1 = { id: "p1", when: "x is given", result: "it parses", why: "else it crashes", behavior: "new" as const, code: [] };
  const planned: ReadonlyArray<Event> = [{ _tag: "Triaged", doneWhen: ["x"] }, { _tag: "Planned", plan: "p", properties: [p1], api: "export const parse: (x: string) => X" }, { _tag: "PlanApproved" }];

  it("writes a test per property before the build, run by code, and builds from its commit", () => {
    const first = { ...rules, testsFirst: true };
    const writing = fold(planned, first);
    expect(writing).toMatchObject({ _tag: "Tests", redo: null, brief: { properties: [p1], api: "export const parse: (x: string) => X", tests: null } });
    expect(moverOf(writing)).toBe("code");
    expect(apply(writing, { _tag: "TestsWritten", sha: A, files: ["a.test.ts"], checked: [{ property: "p1", result: "red" }] }, first)).toMatchObject({
      _tag: "Build",
      task: 0,
      brief: { tests: { sha: A, files: ["a.test.ts"] } },
    });
  });

  it("asks the owner about a surprise, and takes the tests or writes them again", () => {
    const first = { ...rules, testsFirst: true };
    const asked = apply(
      fold(planned, first),
      { _tag: "TestsWritten", sha: A, files: ["a.test.ts"], checked: [{ property: "p1", result: "green" }], found: [{ property: "p1", for: "already_passes" }] },
      first,
    );
    expect(asked).toMatchObject({ _tag: "AwaitTestsOk", sha: A });
    expect(moverOf(asked)).toBe("person");
    expect(apply(asked, { _tag: "TestsOk" }, first)).toMatchObject({ _tag: "Build", brief: { tests: { sha: A } } });
    expect(apply(asked, { _tag: "TestsRedo", note: "test the parser, not the cache" }, first)).toMatchObject({
      _tag: "Tests",
      redo: { note: "test the parser, not the cache", sha: A, files: ["a.test.ts"] },
    });
  });

  it("sends a failed review to the test writer first, then fixes on its tests (tea, routes.ts:332)", () => {
    const first = { ...rules, testsFirst: true };
    const failed = [...toReview, { _tag: "ReviewFailed", sha: A, findings: ["[bug] x — y"] } as const];
    const writing = fold(failed, first);
    expect(writing).toMatchObject({ _tag: "TestFindings", redo: null, fixing: { _tag: "Fix", round: 1, problem: { from: "review", findings: ["[bug] x — y"] } } });
    expect(moverOf(writing)).toBe("code");
    const B = "b".repeat(40);
    const fixing = apply(writing, { _tag: "TestsWritten", sha: B, files: ["x.test.ts"], checked: [{ property: "p1", result: "red" }] }, first);
    expect(fixing).toMatchObject({ _tag: "Fix", round: 1, problem: { from: "review", tests: { sha: B, files: ["x.test.ts"] } } });
    expect(fold(failed, rules)).toMatchObject({ _tag: "Fix", problem: { from: "review" } });
    expect(fold(failed, rules)).not.toHaveProperty("problem.tests");
  });

  it("asks about a finding's test that passes already, and fixes on it or writes it again", () => {
    const first = { ...rules, testsFirst: true };
    const B = "b".repeat(40);
    const asked = fold(
      [
        ...toReview,
        { _tag: "ReviewFailed", sha: A, findings: ["[bug] x — y"] },
        { _tag: "TestsWritten", sha: B, files: ["x.test.ts"], checked: [{ property: "p1", result: "green" }], found: [{ property: "p1", for: "already_passes" }] },
      ],
      first,
    );
    expect(asked).toMatchObject({ _tag: "AwaitTestsOk", sha: B, fixing: { _tag: "Fix" } });
    expect(apply(asked, { _tag: "TestsOk" }, first)).toMatchObject({ _tag: "Fix", problem: { tests: { sha: B } } });
    expect(apply(asked, { _tag: "TestsRedo", note: "it passes: test the edge" }, first)).toMatchObject({
      _tag: "TestFindings",
      redo: { note: "it passes: test the edge", sha: B, files: ["x.test.ts"] },
    });
  });

  it("parks at the rounds cap before the test writer, and a resume writes the tests first", () => {
    const first = { ...rules, rounds: 0, testsFirst: true };
    const parked = fold([...toReview, { _tag: "ReviewFailed", sha: A, findings: ["[bug] x — y"] }], first);
    expect(parked).toMatchObject({ _tag: "Parked", from: { _tag: "TestFindings" } });
    expect(apply(parked, { _tag: "Resumed" }, first)).toMatchObject({ _tag: "TestFindings", fixing: { round: 1 } });
  });

  it("skips tests first with no test command, or no properties", () => {
    const first = { ...rules, testsFirst: true };
    expect(fold(planned, rules)).toMatchObject({ _tag: "Build", brief: { tests: null } });
    expect(fold(toBuild, first)).toMatchObject({ _tag: "Build" });
  });

  describe("rule changes first", () => {
    const change = { path: ".cirak.toml", change: "add [tests] run", why: "tests first needs it" };
    const withExam: ReadonlyArray<Event> = [{ _tag: "Triaged", doneWhen: ["x"] }, { _tag: "Planned", plan: "p", properties: [p1], exam: [change] }, { _tag: "PlanApproved" }];
    const landed: Event = { _tag: "ExamLanded", pr: 9, sha: A, files: [".cirak.toml"] };
    const reviewed: Event = { _tag: "ExamReviewed", sha: A };

    it("lands them in their own PR, reviews them, waits on the owner, merges, then goes to tests", () => {
      const first = { ...rules, testsFirst: true };
      const writing = fold(withExam, first);
      expect(writing).toMatchObject({ _tag: "Exam", changes: [change], tries: 0, redo: null });
      expect(moverOf(writing)).toBe("code");
      const reviewing = apply(writing, landed, first);
      expect(reviewing).toMatchObject({ _tag: "ExamReview", pr: 9, sha: A });
      expect(moverOf(reviewing)).toBe("code");
      expect(() => apply(reviewing, { _tag: "ExamReviewed", sha: B }, first)).toThrow();
      expect(apply(reviewing, { _tag: "ExamCaughtUp", sha: B }, first)).toMatchObject({ _tag: "ExamReview", sha: B });
      const waiting = apply(reviewing, reviewed, first);
      expect(waiting).toMatchObject({ _tag: "AwaitExamOk", pr: 9, sha: A });
      expect(moverOf(waiting)).toBe("person");
      const merging = apply(waiting, { _tag: "ExamApproved" }, first);
      expect(merging).toMatchObject({ _tag: "ExamMerge", pr: 9, sha: A });
      expect(apply(merging, { _tag: "ExamCaughtUp", sha: B }, first)).toMatchObject({ _tag: "ExamMerge", sha: B });
      expect(apply(merging, { _tag: "ExamMerged", sha: B }, first)).toMatchObject({ _tag: "Tests", brief: { properties: [p1] } });
      expect(apply(merging, { _tag: "ExamMerged", sha: B }, rules)).toMatchObject({ _tag: "Build" });
    });

    it("sends them back to their writer on a review's finding, the owner's note or failed checks, then parks", () => {
      const reviewing = apply(fold(withExam, rules), landed, rules);
      const found = apply(reviewing, { _tag: "ExamRedo", note: "a review found: the key is misspelt" }, rules);
      expect(found).toMatchObject({ _tag: "Exam", tries: 1, redo: { pr: 9, sha: A } });
      const waiting = apply(apply(found, landed, rules), reviewed, rules);
      const again = apply(waiting, { _tag: "ExamRedo", note: "keep the old key too" }, rules);
      expect(again).toMatchObject({ _tag: "Exam", tries: 2, redo: { note: "keep the old key too", pr: 9, sha: A } });
      const merging = apply(apply(apply(apply(again, landed, rules), reviewed, rules), { _tag: "ExamApproved" }, rules), { _tag: "ExamRedo", note: "checks red" }, rules);
      expect(merging).toMatchObject({ _tag: "Parked", from: { _tag: "Exam", tries: 3 } });
    });
  });

  describe("mutation", () => {
    const on = { ...rules, mutation: true };
    const m1 = { mutant: "a.ts:1:1:aaaaaa", mutator: "X", original: "a", replacement: "b" };
    const m2 = { mutant: "a.ts:2:1:bbbbbb", mutator: "X", original: "a", replacement: "b" };
    const mutated = (survived: ReadonlyArray<typeof m1>): Event => ({ _tag: "Mutated", sha: A, found: 5, ran: 5, killed: 5 - survived.length, compileErrors: 0, known: 0, survived });
    const mutating = fold(toReview, on);

    it("runs after the checks pass, and goes to review when every mutant is killed", () => {
      expect(mutating).toMatchObject({ _tag: "Mutate", sha: A, pr: 7 });
      expect(moverOf(mutating)).toBe("code");
      expect(apply(mutating, mutated([]), on)).toMatchObject({ _tag: "Review", sha: A });
      expect(fold(toReview, rules)).toMatchObject({ _tag: "Review" });
    });

    it("sends each mutant that lived to the writer; new tests mean the checks run again", () => {
      const answering = apply(mutating, mutated([m1, m2]), on);
      expect(answering).toMatchObject({ _tag: "AnswerMutants", survived: [m1, m2], tries: 0 });
      expect(moverOf(answering)).toBe("code");
      const answered = apply(answering, { _tag: "MutantsAnswered", sha: B, files: ["a.mutants.test.ts"], killed: [m1.mutant], cannot: [], noise: [{ mutant: m2.mutant, why: "a log detail" }] }, on);
      expect(answered).toMatchObject({ _tag: "Check", pr: 7 });
      expect(answered).not.toHaveProperty("survived");
      expect(apply(answering, { _tag: "MutantsAnswered", sha: A, files: [], killed: [], cannot: [], noise: [{ mutant: m1.mutant, why: "x" }, { mutant: m2.mutant, why: "y" }] }, on)).toMatchObject({ _tag: "Review", sha: A });
    });

    it("asks the owner to let a mutant no test can tell apart live, or wants a test", () => {
      const answering = apply(mutating, mutated([m1, m2]), on);
      const asked = apply(answering, { _tag: "MutantsAnswered", sha: B, files: ["t.test.ts"], killed: [m1.mutant], cannot: [{ mutant: m2.mutant, why: "same output" }], noise: [] }, on);
      expect(asked).toMatchObject({ _tag: "AwaitMutantsOk", sha: B, moved: true, survived: [m2] });
      expect(moverOf(asked)).toBe("person");
      expect(apply(asked, { _tag: "MutantsLive" }, on)).toMatchObject({ _tag: "Check" });
      expect(apply(asked, { _tag: "MutantsRedo", note: "check the return value" }, on)).toMatchObject({ _tag: "AnswerMutants", sha: B, survived: [m2] });
    });

    it("sends missed mutants back to the writer, then parks", () => {
      const answering = apply(mutating, mutated([m1, m2]), on);
      const again = apply(answering, { _tag: "MutantsMissed", mutants: [m2.mutant] }, on);
      expect(again).toMatchObject({ _tag: "AnswerMutants", tries: 1, survived: [m2] });
      expect(apply(again, { _tag: "MutantsMissed", mutants: [m2.mutant] }, on)).toMatchObject({ _tag: "Parked", from: { _tag: "AnswerMutants", tries: 2 } });
    });

    it("lets the owner have missed mutants live from the park, with no more tries", () => {
      const answering = apply(mutating, mutated([m1, m2]), on);
      const parked = apply(apply(answering, { _tag: "MutantsMissed", mutants: [m2.mutant] }, on), { _tag: "MutantsMissed", mutants: [m2.mutant] }, on);
      expect(moverOf(parked)).toBe("person");
      const live = apply(parked, { _tag: "MutantsLive" }, on);
      expect(live).toMatchObject({ _tag: "Review", sha: A });
      expect(live).not.toHaveProperty("survived");
      expect(apply(parked, { _tag: "Resumed" }, on)).toMatchObject({ _tag: "AnswerMutants", tries: 2 });
    });

    it("lets no mutants live from a park that is not about mutants", () => {
      const parked = apply(mutating, { _tag: "Stuck", reason: "x" }, on);
      expect(parked).toMatchObject({ _tag: "Parked" });
      expect(() => apply(parked, { _tag: "MutantsLive" }, on)).toThrow();
    });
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

  it("lets the owner close it at any step before the end, with why, and never after", () => {
    const why = { _tag: "ClosedByOwner", why: "split into #47" } as const;
    const working = fold(toReview, rules);
    const parked = apply(working, { _tag: "Stuck", reason: "x" }, rules);
    for (const lane of [start, working, parked])
      expect(apply(lane, why, rules)).toEqual({ _tag: "Closed", reason: "closed by the owner: split into #47" });
    const closed = apply(start, why, rules);
    expect(moverOf(closed)).toBe("nobody");
    expect(() => apply(closed, why, rules)).toThrow(Refused);
    expect(() => apply(closed, { _tag: "Resumed" }, rules)).toThrow(Refused);
    const done = fold([...toReview, { _tag: "ReviewPassed", sha: A }, { _tag: "Merged", sha: A }], rules);
    expect(done._tag).toBe("Done");
    expect(() => apply(done, why, rules)).toThrow(Refused);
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

