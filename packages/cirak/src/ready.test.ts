import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { NO_CHECKS, type ReadyToMerge, readyRules, readyToMerge } from "./ready.ts";

const sha = "a".repeat(40);
const criteria = criteriaOf(["one", "two"]);
const proof = { pr: 7, sha, criteria, judged: [{ id: "c1", version: 1 }, { id: "c2", version: 1 }], head: sha, ci: "Green" as const, tested: "m", tip: "m" };

describe("readyToMerge", () => {
  it("is ready only with a pass for every line at its current version, at the reviewed head", () => {
    expect(readyToMerge(proof)).toEqual({ ready: { pr: 7, sha } });
  });

  it("names every missing piece of proof", () => {
    const answer = readyToMerge({
      ...proof,
      head: "b".repeat(40),
      ci: "Pending",
      criteria: [criteria[0]!, { ...criteria[1]!, version: 2 }, { id: "c3", version: 1, text: "three" }],
    });
    expect(answer).toEqual({
      not: ["the PR is at bbbbbbb, not the reviewed aaaaaaa", "GitHub's CI is still running", "c2 passed at v1, but it is v2 now", "no passing review row for c3"],
    });
  });

  it("is never ready when main moved on after the head was tested", () => {
    expect(readyToMerge({ ...proof, tested: "1111111aaa", tip: "2222222bbb" })).toEqual({
      not: ["main moved to 2222222 after the head was tested on 1111111"],
    });
  });

  it("is never ready on a head with no CI, and says to add checks", () => {
    expect(readyToMerge({ ...proof, ci: "None" })).toEqual({ not: [NO_CHECKS] });
    expect(readyToMerge({ ...proof, ci: "Red" })).toEqual({ not: ["GitHub's CI is red"] });
  });

  it("is never ready on an old review that judged nothing", () => {
    expect(readyToMerge({ ...proof, judged: [] })).toHaveProperty("not");
  });

  it("is never ready when the lane has no done-when line, as tea's proof needs one", () => {
    expect(readyToMerge({ ...proof, criteria: [], judged: [] })).toEqual({ not: ["the lane has no done-when line to prove"] });
  });

  it("still readies the rules PR, which has no done-when lines", () => {
    const { criteria: _c, judged: _j, ...rest } = proof;
    expect(readyRules(rest)).toEqual({ ready: { pr: 7, sha } });
  });

  it("never readies the rules PR on a head with no CI", () => {
    const { criteria: _c, judged: _j, ...rest } = proof;
    expect(readyRules({ ...rest, ci: "None" })).toEqual({ not: [NO_CHECKS] });
  });

  it("makes no ReadyToMerge from a plain object: forge.merge takes only the proof", () => {
    // @ts-expect-error a plain {pr, sha} lacks the brand only ready.ts can put on
    const plain: ReadyToMerge = { pr: 7, sha };
    expect(plain.pr).toBe(7);
  });
});
