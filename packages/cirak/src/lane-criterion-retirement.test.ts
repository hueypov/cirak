import { expect, it } from "vitest";
import { eventOfPlan, type RepoView } from "./intake.ts";
import { apply, type Event, fold, type Lane, type Rules, start } from "./lane.ts";

const rules: Rules = { rounds: 3, askBeforeShip: false, testsFirst: false, mutation: false };
const repo: RepoView = { exists: (path) => path === "README.md", isRule: () => false };
const first = { id: "c1", text: "Document installation" };
const second = { id: "c2", text: "Document the test command" };
const third = { id: "c3", text: "Document deployment" };

const initial = (lines: [string, ...string[]]): Lane => {
  const triaged = apply(start, { _tag: "Triaged", doneWhen: lines }, rules);
  return apply(triaged, { _tag: "Planned", plan: "Update README.md" }, rules);
};

const revisePlan = (
  waiting: Lane,
  note: string,
  doneWhen: ReadonlyArray<{ id: string | null; text: string }>,
  ids: string[],
) => {
  const planning = apply(waiting, { _tag: "PlanChangesAsked", note }, rules);
  if (planning._tag !== "Plan") throw new Error("Expected the owner's note to reopen planning");
  const answer = eventOfPlan(
    {
      plan: "Update the README sections",
      files: [{ path: "README.md", new: false }],
      covers: ids.map((criterion) => ({ criterion, by: "Update the corresponding README section" })),
      properties: [],
      noTestsWhy: "Only documentation changes",
      api: null,
      exam: [],
      doneWhen,
      tasks: [{ title: "Update documentation", criteria: ids, files: ["README.md"] }],
      questions: [],
      gaps: [],
      pointers: [],
      jobs: [],
    },
    planning.criteria,
    true,
    repo,
    planning.nextCriterionId,
  );
  if ("refused" in answer) throw new Error(answer.refused);
  const revised = apply(planning, answer.event, rules);
  if (revised._tag !== "AwaitPlanOk") throw new Error("Expected an accepted plan");
  return revised;
};

const dropThird = () =>
  revisePlan(initial([first.text, second.text, third.text]), "Drop deployment", [first, second], ["c1", "c2"]);

it("assigns c4 v1 and c5 v1 in order to two owner additions after dropping c3", () => {
  const dropped = dropThird();
  expect(dropped.criteria.map((line) => line.id)).toEqual(["c1", "c2"]);
  const setup = { id: null, text: "Document environment setup" };
  const cleanup = { id: null, text: "Document cleanup" };
  const revised = revisePlan(dropped, "Add setup and cleanup", [first, second, setup, cleanup], ["c1", "c2", "c4", "c5"]);
  expect(revised.criteria).toMatchObject([
    { ...first, version: 1 },
    { ...second, version: 1 },
    { id: "c4", version: 1, text: setup.text },
    { id: "c5", version: 1, text: cleanup.text },
  ]);
});

it("assigns c4 v1 after replaying a plan that added c3 and a later plan that dropped c2 and c3", () => {
  // Saved events from before the counter existed contain only the successive lists.
  const saved: Event[] = [
    { _tag: "Triaged", doneWhen: [first.text, second.text] },
    { _tag: "Planned", plan: "Update README.md" },
    { _tag: "PlanChangesAsked", note: "Add deployment" },
    {
      _tag: "Planned",
      plan: "Include deployment",
      criteria: [{ ...first, version: 1 }, { ...second, version: 1 }, { ...third, version: 1, by: "owner" }],
    },
    { _tag: "PlanChangesAsked", note: "Keep installation only" },
    { _tag: "Planned", plan: "Document installation only", criteria: [{ ...first, version: 1 }] },
  ];
  const reloaded = fold(saved, rules);
  expect(reloaded).toMatchObject({ _tag: "AwaitPlanOk", criteria: [{ ...first, version: 1 }] });
  const extra = { id: null, text: "Document upgrades" };
  const revised = revisePlan(reloaded, "Add upgrades", [first, extra], ["c1", "c4"]);
  expect(revised.criteria).toMatchObject([
    { ...first, version: 1 },
    { id: "c4", version: 1, text: extra.text },
  ]);
});

it("adds an uncovered review finding as c4 v1 after the owner drops c3 and approves c1 and c2", () => {
  const build = apply(dropThird(), { _tag: "PlanApproved" }, rules);
  expect(build).toMatchObject({ _tag: "Build", brief: { criteria: [first, second] } });
  const checking = apply(build, { _tag: "Built", pr: 7 }, rules);
  const sha = "a".repeat(40);
  const reviewing = apply(checking, { _tag: "ChecksPassed", sha }, rules);
  const problem = "The license link resolves to the license file";
  const fixing = apply(reviewing, { _tag: "ReviewFailed", sha, findings: ["Broken license link"], found: [problem] }, rules);
  expect(fixing).toMatchObject({
    _tag: "Fix",
    brief: {
      criteria: [
        { ...first, version: 1 },
        { ...second, version: 1 },
        { id: "c4", version: 1, text: problem, by: "review" },
      ],
    },
  });
});

it("keeps c2 and advances it to v2 when the owner rewords it", () => {
  const waiting = initial([first.text, second.text]);
  const reworded = { id: "c2", text: "Document the command for running unit tests" };
  const revised = revisePlan(waiting, "Clarify which tests to run", [first, reworded], ["c1", "c2"]);
  expect(revised.criteria.find((line) => line.id === "c2")).toMatchObject({ ...reworded, version: 2 });
});
