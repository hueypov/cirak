import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { readyToMerge } from "./ready.ts";

const sha = "a".repeat(40);
const proof = {
  pr: 7,
  sha,
  criteria: criteriaOf(["one", "two"]),
  judged: [
    { id: "c1", version: 1 },
    { id: "c2", version: 1 },
  ],
  head: sha,
  ci: "Green" as const,
  tested: "m",
  tip: "m",
};

describe("readyToMerge on red, running and green CI", () => {
  it("gives red and running CI their own reason alone, and readies green CI", () => {
    expect(readyToMerge({ ...proof, ci: "Red" })).toEqual({ not: ["GitHub's CI is red"] });
    expect(readyToMerge({ ...proof, ci: "Pending" })).toEqual({ not: ["GitHub's CI is still running"] });
    expect(readyToMerge({ ...proof, ci: "Green" })).toEqual({ ready: { pr: 7, sha } });
  });
});
