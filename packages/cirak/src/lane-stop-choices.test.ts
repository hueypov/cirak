import { describe, expect, it } from "vitest";
import { briefOf } from "./briefs.ts";
import { defaults } from "./config.ts";
import { apply, cutProblem, type Event, fold, type Lane, Refused, type Rules, unbuiltOf } from "./lane.ts";
import { decisionsOf } from "./review.ts";
import { commentOf, issueLineOf } from "./work.ts";

const rules: Rules = { rounds: 1, askBeforeShip: false, testsFirst: true, mutation: false };
const A = "a".repeat(40);
const B = "b".repeat(40);
const D = "d".repeat(40);

const tasks = [
  { title: "one", criteria: ["c1"], files: ["a.ts"] },
  { title: "two", criteria: ["c2"], files: ["b.ts"] },
  { title: "three", criteria: ["c3"], files: ["c.ts"] },
];
const whole: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["x", "y", "z"] },
  { _tag: "Planned", plan: "p" },
  { _tag: "PlanApproved" },
  { _tag: "Built", pr: 7 },
];
const split: ReadonlyArray<Event> = [whole[0]!, { _tag: "Planned", plan: "p", tasks }, { _tag: "PlanApproved" }, { _tag: "TaskBuilt" }];
const failed: Event = { _tag: "ReviewFailed", sha: A, findings: ["f1", "f2"] };
const spent: ReadonlyArray<Event> = [{ _tag: "ChecksPassed", sha: A }, failed, { _tag: "TestsWritten", sha: A, files: [], checked: [] }, { _tag: "Fixed" }, { _tag: "ChecksPassed", sha: A }, failed];
const parkedAt = (events: ReadonlyArray<Event>, by: Rules = rules): Extract<Lane, { _tag: "Parked" }> => {
  const lane = fold(events, by);
  if (lane._tag !== "Parked") throw new Error(`expected a stop, not ${lane._tag}`);
  return lane;
};

describe("the stop after the last fix round", () => {
  it("names the tasks no builder has started, and says a point has no answer when the review gave none", () => {
    const stop = parkedAt([...split, ...spent]);
    expect(unbuiltOf(stop)).toEqual([{ n: 2, title: "two" }, { n: 3, title: "three" }]);
    const comment = commentOf(failed, stop);
    expect(comment).toContain('task 2 ("two"), task 3 ("three")');
    expect(comment).toContain("1 not said, 2 not said");
    expect(issueLineOf(failed, stop, 7, "url")).toContain("**cut the scope**");
  });

  it("keeps a plain resume, and no stop, for a conflict with main", () => {
    const parked = parkedAt([...whole, { _tag: "ChecksFailed", sha: A, output: "red" }, { _tag: "Fixed" }, { _tag: "MainConflicts", files: ["a.ts"] }]);
    expect(parked.stop).toBeUndefined();
    expect(parked.reason).toContain("Resume");
  });

  it("drops the yes to merge as it is when the checks or CI fail after it, and stops again", () => {
    const taken = apply(parkedAt([...whole, ...spent]), { _tag: "TakenAsIs" }, rules);
    expect(apply(taken, { _tag: "ChecksFailed", sha: A, output: "red" }, rules)).toMatchObject({ _tag: "Parked", stop: { mergeable: false } });
    const shipping = apply(taken, { _tag: "ChecksPassed", sha: A }, rules);
    expect(shipping).toMatchObject({ _tag: "Ship", asIs: true });
    expect(apply(shipping, { _tag: "CiFailed", sha: A, output: "red" }, rules)).toMatchObject({ _tag: "Parked", stop: { mergeable: false } });
    // Main moving is not a change to the work: the yes holds through the merge of it.
    const again = apply(apply(shipping, { _tag: "MainMoved" }, rules), { _tag: "CaughtUp", sha: D }, rules);
    expect(apply(again, { _tag: "ChecksPassed", sha: D }, rules)).toMatchObject({ _tag: "Ship", asIs: true, sha: D });
    // Checks at a commit the yes did not cover lead to a review.
    expect(apply(taken, { _tag: "ChecksPassed", sha: B }, rules)).toMatchObject({ _tag: "Review", sha: B });
  });

  it("takes the work as it is only at a stop a review made", () => {
    const red: ReadonlyArray<Event> = [{ _tag: "ChecksFailed", sha: A, output: "red" }, { _tag: "Fixed" }, { _tag: "ChecksFailed", sha: A, output: "red" }];
    expect(() => apply(parkedAt([...whole, ...red]), { _tag: "TakenAsIs" }, rules)).toThrow(Refused);
  });
});

describe("cutting the scope", () => {
  it("refuses unknown ids, dropping every line, and a park that is not a stop", () => {
    const stop = parkedAt([...whole, ...spent]);
    expect(cutProblem(stop, ["c1", "c9"])).toContain("c9");
    expect(cutProblem(stop, ["c1", "c2", "c3"])).toContain("every");
    expect(cutProblem(stop, [])).toBeNull();
    expect(cutProblem(parkedAt([...whole, { _tag: "Stuck", reason: "main is red" }]), ["c1"])).not.toBeNull();
    expect(() => apply(stop, { _tag: "ScopeCut", note: "n", drop: ["c9"] }, rules)).toThrow(Refused);
  });

  it("leaves out a later task whose lines are all dropped, and builds the next one", () => {
    const events: ReadonlyArray<Event> = [...split, ...spent, { _tag: "ScopeCut", note: "no second part", drop: ["c2"] }, { _tag: "Fixed" }, { _tag: "ChecksPassed", sha: B }, { _tag: "ReviewPassed", sha: B }];
    expect(fold(events, rules)).toMatchObject({ _tag: "Build", task: 1, brief: { tasks: [{ title: "one" }, { title: "three" }] } });
  });

  it("gives one round only, even when a stall left more", () => {
    const many = { ...rules, rounds: 5, testsFirst: false };
    const red: Event = { _tag: "ChecksFailed", sha: A, output: "red" };
    const events: ReadonlyArray<Event> = [...whole, red, { _tag: "Fixed" }, red, { _tag: "Fixed" }, red, { _tag: "ScopeCut", note: "less" }, { _tag: "Fixed" }, { _tag: "ChecksPassed", sha: A }, failed];
    expect(parkedAt(events.slice(0, -4), many).reason).toContain("stalled");
    expect(parkedAt(events, many).stop).toMatchObject({ mergeable: true });
  });

  it("tells the fixer and the reviewer as an owner decision, and that nothing may be left to fix", () => {
    const cut: Event = { _tag: "ScopeCut", note: "leave y for later", drop: ["c2"] };
    const decisions = decisionsOf([...whole, ...spent, cut]);
    expect(decisions).toEqual([{ id: "q1", ask: expect.stringContaining("c2"), answer: "leave y for later" }]);
    const lane = fold([...whole, ...spent, cut], rules);
    if (lane._tag !== "Fix") throw new Error(`expected a fix, not ${lane._tag}`);
    const brief = briefOf(lane, { owner: "o", name: "r" }, 3, { title: "t", body: "b", url: "u", open: true }, defaults, decisions);
    expect(brief).toContain("leave y for later");
    expect(brief).toContain("commit nothing");
  });
});
