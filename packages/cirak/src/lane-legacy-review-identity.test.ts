import { expect, it } from "vitest";
import { apply, type Event, fold, type Rules } from "./lane.ts";
import { readyToMerge } from "./ready.ts";

it("keeps a legacy finding and its saved pass together on replay without passing a new finding", () => {
  const rules: Rules = { rounds: 3, askBeforeShip: false, testsFirst: false, mutation: false };
  const first = { id: "c1", version: 1, text: "Document installation" };
  const second = { id: "c2", version: 1, text: "Document the test command" };
  const beforeFix = "a".repeat(40);
  const sha = "b".repeat(40);
  const main = "c".repeat(40);
  const prefix: Event[] = [
    { _tag: "Triaged", doneWhen: [first.text, second.text, "Document deployment"] },
    { _tag: "Planned", plan: "Update README.md" },
    { _tag: "PlanChangesAsked", note: "Drop deployment" },
    { _tag: "Planned", plan: "Document installation and testing", criteria: [first, second] },
    { _tag: "PlanApproved" },
    { _tag: "Built", pr: 7 },
    { _tag: "ChecksPassed", sha: beforeFix },
  ];
  const problem = "The license link resolves to the license file";
  // The old writer saved only the finding's words here. Its later pass records c3.
  const savedPass = [
    { id: "c1", version: 1 },
    { id: "c2", version: 1 },
    { id: "c3", version: 1 },
  ];
  const saved: Event[] = [
    ...prefix,
    { _tag: "ReviewFailed", sha: beforeFix, findings: ["Broken license link"], found: [problem] },
    { _tag: "Fixed" },
    { _tag: "ChecksPassed", sha },
    { _tag: "ReviewPassed", sha, judged: savedPass },
  ];
  const shipping = fold(saved, rules);
  if (shipping._tag !== "Ship") throw new Error(`Expected Ship, got ${shipping._tag}`);
  const green = { head: sha, ci: "Green" as const, tested: main, tip: main, goesInto: "main", base: "main" };
  const proof = {
    ...green,
    pr: shipping.pr,
    sha: shipping.sha,
    criteria: shipping.brief.criteria,
    judged: shipping.judged,
  };
  expect(readyToMerge(proof)).toEqual({ ready: { pr: 7, sha } });
  expect(proof.criteria).toHaveLength(3);
  expect(proof.criteria).toEqual(expect.arrayContaining([
    expect.objectContaining(first),
    expect.objectContaining(second),
    expect.objectContaining({ text: problem, version: 1, by: "review" }),
  ]));
  expect(readyToMerge({ ...proof, judged: proof.judged.filter((row) => row.id === "c1" || row.id === "c2") }))
    .toHaveProperty("not");

  // A new review at the same point in planning must skip the retired c3.
  const otherProblem = "The support link opens the issue tracker";
  const fixing = apply(fold(prefix, rules), {
    _tag: "ReviewFailed", sha: beforeFix, findings: ["Broken support link"], found: [otherProblem],
  }, rules);
  if (fixing._tag !== "Fix") throw new Error(`Expected Fix, got ${fixing._tag}`);
  expect(fixing.brief.criteria).toContainEqual(expect.objectContaining({
    id: "c4", version: 1, text: otherProblem, by: "review",
  }));
  expect(readyToMerge({ ...green, pr: 7, sha, criteria: fixing.brief.criteria, judged: savedPass }))
    .toHaveProperty("not");
});
