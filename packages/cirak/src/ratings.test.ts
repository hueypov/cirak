import { describe, expect, it } from "vitest";
import { foundOf, modeOf, type Rating, talliesOf } from "./ratings.ts";

const rating = (finding: number, rule: string, as: Rating["as"], at = 5, issue = 1): Rating => ({ issue, at, finding, rule, as });
const found = (finding: number, rule: string, issue = 1) => ({ key: `${issue}/5/${finding}`, rule });

describe("ratings, as tea's Rate", () => {
  it("counts each finding once, as its last rating, else noise once its lane merged, else open", () => {
    const tallies = talliesOf(
      [found(1, "bug"), found(2, "bug"), found(3, "bug"), found(1, "bug", 2)],
      [rating(1, "bug", "noise"), rating(1, "bug", "fix")],
      new Set(["2"]),
    );
    expect(tallies.get("bug")).toEqual({ fix: 1, noise: 1, open: 2 });
  });

  it("says a check has earned blocking only with enough counted ratings and no noise", () => {
    expect(modeOf({ fix: 2, noise: 0, open: 5 })).toBe("advise");
    expect(modeOf({ fix: 3, noise: 0, open: 0 })).toBe("block");
    expect(modeOf({ fix: 9, noise: 1, open: 0 })).toBe("advise");
  });

  it("reads a lane's check findings with their keys, and no other kind", () => {
    expect(
      foundOf(4, [
        { _tag: "ChecksPassed", sha: "a".repeat(40) },
        { _tag: "ReviewFailed", sha: "a".repeat(40), findings: ["c1 not met — x", "[bug] a.ts:2 — y"] },
      ]),
    ).toEqual([{ key: "4/2/2", rule: "bug" }]);
  });
});
