import { describe, expect, it } from "vitest";
import { apply, type Event, fold, type Lane, Refused, type Rules, start } from "./lane.ts";

// Tests first and mutation on, as the job's fixture says.
const rules: Rules = { rounds: 3, askBeforeShip: false, testsFirst: true, mutation: true };
const A = "a".repeat(40);
const B = "b".repeat(40);

const mutatedClean = (sha: string): Event => ({ _tag: "Mutated", sha, found: 0, ran: 0, killed: 0, compileErrors: 0, known: 0, survived: [] });

const toBuild: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["README has a Scripts section"] },
  { _tag: "Planned", plan: "Edit README.md" },
  { _tag: "PlanApproved" },
];

// Built on PR 7, checks passed once, mutation clean, one failed review with one finding: at TestFindings on round 1.
const toFindings: ReadonlyArray<Event> = [
  ...toBuild,
  { _tag: "Built", pr: 7 },
  { _tag: "ChecksPassed", sha: A },
  mutatedClean(A),
  { _tag: "ReviewFailed", sha: A, findings: ["[bug] x — y"] },
];

const stuckAtFindings = (): Lane => fold([...toFindings, { _tag: "Stuck", reason: "the owner will fix it by hand" }], rules);

// rounds: 1, and a second failed review after the fix round: parked on rounds spent, from TestFindings.
const oneRound: Rules = { ...rules, rounds: 1 };
const spentAtFindings = (): Lane =>
  fold(
    [
      ...toFindings,
      { _tag: "TestsWritten", sha: B, files: ["x.test.ts"], checked: [{ property: "p1", result: "red" }] },
      { _tag: "Fixed" },
      { _tag: "ChecksPassed", sha: B },
      mutatedClean(B),
      { _tag: "ReviewFailed", sha: B, findings: ["[bug] still x"] },
    ],
    oneRound,
  );

describe("resume --recheck from a lane parked at TestFindings", () => {
  it("p1: a lane parked from TestFindings with Stuck rechecks into Check with pr 7 and round 1", () => {
    const parked = stuckAtFindings();
    expect(parked).toMatchObject({ _tag: "Parked", from: { _tag: "TestFindings", fixing: { round: 1, pr: 7 } } });
    expect(apply(parked, { _tag: "Resumed", recheck: true }, rules)).toMatchObject({ _tag: "Check", pr: 7, round: 1 });
  });

  it("p2: a lane parked from TestFindings on rounds spent rechecks into Check, keeping the parked fix round's round", () => {
    const parked = spentAtFindings();
    if (parked._tag !== "Parked" || parked.from._tag !== "TestFindings") throw new Error(`expected a TestFindings park, got ${JSON.stringify(parked)}`);
    const round = parked.from.fixing.round;
    expect(round).toBeGreaterThan(oneRound.rounds);
    const again = apply(parked, { _tag: "Resumed", recheck: true }, oneRound);
    expect(again).toMatchObject({ _tag: "Check", pr: 7, round });
  });

  it("p3: after a recheck from a TestFindings park, passing checks go to Mutate with mutation on, and to Review with it off", () => {
    const checking = apply(stuckAtFindings(), { _tag: "Resumed", recheck: true }, rules);
    expect(apply(checking, { _tag: "ChecksPassed", sha: B }, rules)).toMatchObject({ _tag: "Mutate", pr: 7, sha: B });
    expect(apply(checking, { _tag: "ChecksPassed", sha: B }, { ...rules, mutation: false })).toMatchObject({ _tag: "Review", pr: 7, sha: B });
  });

  it("p4: a lane parked from Triage refuses a recheck", () => {
    const parked = apply(start, { _tag: "Stuck", reason: "x" }, rules);
    expect(() => apply(parked, { _tag: "Resumed", recheck: true }, rules)).toThrow(Refused);
  });

  it("p5: a lane parked from TestFindings resumed without recheck is back at TestFindings with the same fixing round", () => {
    const parked = stuckAtFindings();
    if (parked._tag !== "Parked" || parked.from._tag !== "TestFindings") throw new Error(`expected a TestFindings park, got ${JSON.stringify(parked)}`);
    const resumed = apply(parked, { _tag: "Resumed" }, rules);
    expect(resumed).toMatchObject({ _tag: "TestFindings" });
    expect(resumed._tag === "TestFindings" && resumed.fixing).toEqual(parked.from.fixing);
  });
});
