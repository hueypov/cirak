import { describe, expect, it } from "vitest";
import { apply, type Event, fold, type Lane, type Rules } from "./lane.ts";

// The held tests of a split plan (issue #171), on the paths work-split-tests.test.ts does not take.

const rules: Rules = { rounds: 0, askBeforeShip: false, testsFirst: true, mutation: false };
const HEAD = "a".repeat(40);
const FULL = "b".repeat(40);
const WORK = "c".repeat(40);

const written = (found: boolean): Event => ({
  _tag: "TestsWritten",
  sha: HEAD,
  files: ["a.test.ts", "b.test.ts", "c.test.ts"],
  checked: [],
  held: { from: FULL, tasks: [{ task: 2, files: ["b.test.ts"] }, { task: 3, files: ["c.test.ts"] }] },
  ...(found ? { found: [{ property: "p1", for: "already_passes" }] as const } : {}),
});
const planned: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["one", "two", "three"] },
  {
    _tag: "Planned",
    plan: "Three parts.",
    properties: ([1, 2, 3] as const).map((n) => ({ id: `p${n}`, when: "w", result: "r", why: "y", behavior: "new" as const, code: [], task: n })) as never,
    tasks: [1, 2, 3].map((n) => ({ title: `part ${n}`, criteria: [`c${n}`], files: [] })),
  },
  { _tag: "PlanApproved" },
];
const reviewed: ReadonlyArray<Event> = [{ _tag: "TaskBuilt" }, { _tag: "ChecksPassed", sha: WORK }, { _tag: "ReviewPassed", sha: WORK }];
const on = (lane: Lane, ...events: ReadonlyArray<Event>) => events.reduce((l, e) => apply(l, e, rules), lane);

describe("the held tests of a split plan", () => {
  it("tests the owner sends back are written again from the commit that has every test", () => {
    const lane = on(fold([...planned, written(true)], rules), { _tag: "TestsRedo", note: "again" });
    expect(lane).toMatchObject({ _tag: "Tests", redo: { sha: FULL, files: ["a.test.ts", "b.test.ts", "c.test.ts"] } });
  });

  it("a stop while a task gets its tests cannot be resumed past it, also with a recheck", () => {
    const giving = fold([...planned, written(false), ...reviewed], rules);
    expect(giving).toMatchObject({ _tag: "GiveTests", task: 1, held: { from: FULL, files: ["b.test.ts"] } });
    expect(on(giving, { _tag: "Stuck", reason: "git failed" }, { _tag: "Resumed", recheck: true })).toEqual(giving);
  });

  it("a held test whose path another file has stays held for its builder, with a note of where it is", () => {
    const lane = on(fold([...planned, written(false), ...reviewed], rules), { _tag: "TestsGiven", sha: WORK, files: [], kept: ["b.test.ts"] });
    expect(lane).toMatchObject({ _tag: "Build", task: 1, brief: { tests: { files: ["a.test.ts"] } } });
    if (lane._tag !== "Build") return;
    expect(lane.brief.tasks.map((t) => t.held?.files)).toEqual([undefined, ["b.test.ts"], ["c.test.ts"]]);
    expect(lane.brief.notes?.join()).toContain(`${FULL}:b.test.ts`);
  });

  it("a cut task takes its Properties and held tests with it, and the next task's follow its new number", () => {
    const stopped = fold([...planned, written(false), { _tag: "TaskBuilt" }, { _tag: "ChecksFailed", sha: WORK, output: "red" }], rules);
    const lane = on(stopped, { _tag: "ScopeCut", note: "less", drop: ["c2"] }, { _tag: "Fixed" }, ...reviewed.slice(1));
    expect(lane).toMatchObject({ _tag: "GiveTests", task: 1, held: { files: ["c.test.ts"] } });
    expect(lane._tag === "GiveTests" ? lane.brief.properties.map((p) => [p.id, p.task]) : null).toEqual([["p1", 1], ["p3", 2]]);
  });
});
