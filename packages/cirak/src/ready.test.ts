import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { readyToMerge } from "./ready.ts";

const sha = "a".repeat(40);
const criteria = criteriaOf(["one", "two"]);
const proof = { pr: 7, sha, criteria, judged: [{ id: "c1", version: 1 }, { id: "c2", version: 1 }], head: sha };

describe("readyToMerge", () => {
  it("is ready only with a pass for every line at its current version, at the reviewed head", () => {
    expect(readyToMerge(proof)).toEqual({ ready: { pr: 7, sha } });
  });

  it("names every missing piece of proof", () => {
    const answer = readyToMerge({
      ...proof,
      head: "b".repeat(40),
      criteria: [criteria[0]!, { ...criteria[1]!, version: 2 }, { id: "c3", version: 1, text: "three" }],
    });
    expect(answer).toEqual({
      not: ["the PR is at bbbbbbb, not the reviewed aaaaaaa", "c2 passed at v1, but it is v2 now", "no passing review row for c3"],
    });
  });

  it("is never ready on an old review that judged nothing", () => {
    expect(readyToMerge({ ...proof, judged: [] })).toHaveProperty("not");
  });
});
