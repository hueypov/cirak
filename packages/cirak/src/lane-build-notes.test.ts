import { describe, expect, it } from "vitest";
import { apply, type Event, fold, type Rules } from "./lane.ts";

const rules: Rules = { rounds: 3, askBeforeShip: false, testsFirst: false, mutation: false };

const whole: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["x"] },
  { _tag: "Planned", plan: "p" },
  { _tag: "PlanApproved" },
];

const tasks = [
  { title: "a", criteria: ["c1"], files: ["a.ts"] },
  { title: "b", criteria: ["c2"], files: ["b.ts"] },
];
const split: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["x", "y"] },
  { _tag: "Planned", plan: "p", tasks },
  { _tag: "PlanApproved" },
];

const left = "Left undone: port test: EADDRINUSE";

describe("build notes without deviations", () => {
  it("keeps a Built or TaskBuilt event's notes on the lane brief when the event carries no deviations", () => {
    // `said` leaves `deviations` out when the report has none: the event carries only notes.
    const built = apply(fold(whole, rules), { _tag: "Built", summary: "did it", notes: [left] }, rules);
    expect(built).toMatchObject({ _tag: "Check", brief: { notes: [left], deviations: [] } });

    const taskBuilt = apply(fold(split, rules), { _tag: "TaskBuilt", notes: [left] }, rules);
    expect(taskBuilt).toMatchObject({ _tag: "Check", task: 0, brief: { notes: [left], deviations: [] } });
  });
});
