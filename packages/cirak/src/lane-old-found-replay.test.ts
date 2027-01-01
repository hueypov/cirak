import { expect, it } from "vitest";
import { type Event, fold, type Rules } from "./lane.ts";
import { readyToMerge } from "./ready.ts";

// Reviews no longer add done-when lines, but lanes saved before that have events that did (issue #93).

it("p7: an old lane whose failed review added a line, passed later, replays with that line under its old id and is ready to ship", () => {
  const rules: Rules = { rounds: 3, askBeforeShip: false, testsFirst: false, mutation: false };
  const before = "a".repeat(40);
  const sha = "b".repeat(40);
  const main = "c".repeat(40);
  const problem = "A second start works";
  const first = { id: "c1", version: 1, text: "The lease expires" };
  const second = { id: "c2", version: 1, text: "The comment names the operator" };

  // The plan dropped c3. The oldest records used that id again; later ones, marked `foundIds`, skip it.
  const records: ReadonlyArray<{ readonly id: string; readonly failed: Event }> = [
    { id: "c3", failed: { _tag: "ReviewFailed", sha: before, findings: ["a second start crashes"], found: [problem] } },
    { id: "c4", failed: { _tag: "ReviewFailed", sha: before, findings: ["a second start crashes"], found: [problem], foundIds: "lane" } },
  ];
  for (const { id, failed } of records) {
    const lane = fold(
      [
        { _tag: "Triaged", doneWhen: [first.text, second.text, "A line the owner drops"] },
        { _tag: "Planned", plan: "the first plan" },
        { _tag: "PlanChangesAsked", note: "drop the last line" },
        { _tag: "Planned", plan: "the plan", criteria: [first, second] },
        { _tag: "PlanApproved" },
        { _tag: "Built", pr: 12 },
        { _tag: "ChecksPassed", sha: before },
        failed,
        { _tag: "Fixed" },
        { _tag: "ChecksPassed", sha },
        {
          _tag: "ReviewPassed",
          sha,
          judged: [
            { id: "c1", version: 1 },
            { id: "c2", version: 1 },
            { id, version: 1 },
          ],
        },
      ],
      rules,
    );
    if (lane._tag !== "Ship") throw new Error(`Expected Ship, got ${lane._tag}`);
    expect(lane.brief.criteria).toHaveLength(3);
    expect(lane.brief.criteria).toContainEqual(expect.objectContaining({ id, version: 1, text: problem }));
    expect(
      readyToMerge({ head: sha, ci: "Green", tested: main, tip: main, goesInto: "main", base: "main", pr: lane.pr, sha: lane.sha, criteria: lane.brief.criteria, judged: lane.judged }),
    ).toEqual({ ready: { pr: 12, sha } });
  }
});
