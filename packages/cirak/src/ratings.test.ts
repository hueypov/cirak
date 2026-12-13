import { describe, expect, it } from "vitest";
import { adviseOf, modeOf, type Rating, talliesOf } from "./ratings.ts";

const rating = (finding: number, rule: string, as: Rating["as"], at = 5): Rating => ({ issue: 1, at, finding, rule, as });

describe("ratings", () => {
  it("counts each finding once, as its last rating", () => {
    const tallies = talliesOf([rating(1, "bug", "noise"), rating(1, "bug", "fix"), rating(2, "bug", "noise")]);
    expect(tallies.get("bug")).toEqual({ fix: 1, noise: 1 });
  });

  it("lets a rule block until it has more noise than fix, and at least two noise", () => {
    expect(modeOf({ fix: 0, noise: 1 })).toBe("block");
    expect(modeOf({ fix: 2, noise: 2 })).toBe("block");
    expect(modeOf({ fix: 1, noise: 2 })).toBe("advise");
    expect([...adviseOf([rating(1, "smallest-change", "noise"), rating(2, "smallest-change", "noise"), rating(3, "bug", "noise")])]).toEqual([
      "smallest-change",
    ]);
  });
});
