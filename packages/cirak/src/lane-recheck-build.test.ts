import { describe, expect, it } from "vitest";
import { apply, type Event, fold, type Lane, type Rules } from "./lane.ts";

const rules: Rules = { rounds: 3, askBeforeShip: false, testsFirst: false, mutation: false };
const A = "a".repeat(40);
const B = "b".repeat(40);

const stuck: Event = { _tag: "Stuck", reason: "a protected test fails tsc" };
const recheck: Event = { _tag: "Resumed", recheck: true };

/** Both ways a builder parks its lane: it got stuck, or it changed nothing. */
const parks: ReadonlyArray<Event> = [stuck, { _tag: "BuiltNothing", says: "it is already built" }];

/** A plan built as one, approved: at Build. */
const oneBuild: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["README has a Scripts section"] },
  { _tag: "Planned", plan: "Edit README.md" },
  { _tag: "PlanApproved" },
];

const taskA = { title: "a", criteria: ["c1"], files: ["a.ts"] };
const taskB = { title: "b", criteria: ["c2"], files: ["b.ts"] };
const taskC = { title: "c", criteria: ["c3"], files: ["c.ts"] };

const twoTasks: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["x", "y"] },
  { _tag: "Planned", plan: "p", tasks: [taskA, taskB] },
  { _tag: "PlanApproved" },
];

const threeTasks: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["x", "y", "z"] },
  { _tag: "Planned", plan: "p", tasks: [taskA, taskB, taskC] },
  { _tag: "PlanApproved" },
];

/** One task that is not the last, built and passed: the lane goes on to the next task's Build. */
const taskDone: ReadonlyArray<Event> = [
  { _tag: "TaskBuilt", deviations: ["kept the old name"] },
  { _tag: "ChecksPassed", sha: A },
  { _tag: "ReviewPassed", sha: A },
];

/** The three-task lane at Build for `task`, from 0. */
const buildingTask = (task: number): Lane => fold([...threeTasks, ...Array.from({ length: task }, () => taskDone).flat()], rules);

describe("resume --recheck from a lane parked at Build", () => {
  it("p1: a one-build lane whose builder got stuck rechecks into Check with no PR, round 0 and no single task", () => {
    const parked = fold([...oneBuild, stuck], rules);
    expect(parked).toMatchObject({ _tag: "Parked", from: { _tag: "Build" } });
    expect(apply(parked, recheck, rules)).toMatchObject({ _tag: "Check", pr: null, round: 0, task: null });
  });

  it("p2: a three-task lane parked from Build on any task rechecks into Check for that same task", () => {
    for (const task of [0, 1, 2]) {
      for (const park of parks) {
        const parked = apply(buildingTask(task), park, rules);
        expect(parked).toMatchObject({ _tag: "Parked", from: { _tag: "Build", task } });
        expect(apply(parked, recheck, rules)).toMatchObject({ _tag: "Check", task });
      }
    }
  });

  it("p3: after a recheck on the first of two tasks, passing checks and review take the lane to Build for the second", () => {
    const checking = fold([...twoTasks, stuck, recheck], rules);
    const reviewing = apply(checking, { _tag: "ChecksPassed", sha: B }, rules);
    expect(apply(reviewing, { _tag: "ReviewPassed", sha: B }, rules)).toMatchObject({ _tag: "Build", task: 1 });
  });

  it("p4: a lane parked from Build and resumed without recheck is back at Build on the same task with the same brief", () => {
    for (const building of [fold(oneBuild, rules), buildingTask(0), buildingTask(1), buildingTask(2)]) {
      if (building._tag !== "Build") throw new Error(`expected a lane at Build, got ${JSON.stringify(building)}`);
      for (const park of parks) {
        const resumed = apply(apply(building, park, rules), { _tag: "Resumed" }, rules);
        expect(resumed).toMatchObject({ _tag: "Build", task: building.task });
        expect(resumed._tag === "Build" && resumed.brief).toEqual(building.brief);
      }
    }
  });

  it("p5: a build the owner sent back, parked from PutBack, rechecks into PutBack with the same files and note", () => {
    const files = ["a.test.ts", "b.test.ts"] as const;
    const note = "keep the tests as they were";
    const parked = fold([...oneBuild, { _tag: "Built", touched: { files, from: A } }, { _tag: "TouchedRedo", note }, stuck], rules);
    expect(parked).toMatchObject({ _tag: "Parked", from: { _tag: "PutBack" } });
    expect(apply(parked, recheck, rules)).toMatchObject({ _tag: "PutBack", files, note });
  });
});
