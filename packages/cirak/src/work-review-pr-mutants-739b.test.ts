import { describe, expect, it } from "vitest";
import type { Event, Lane } from "./lane.ts";
import { commentOf } from "./work.ts";

const SHA = "a".repeat(40);

const reviewLane = (round: number, criteria: ReadonlyArray<{ id: string; text: string }>): Lane =>
  ({ _tag: "Review", sha: SHA, brief: { criteria }, pr: 12, round, opens: [], task: null }) as unknown as Lane;

describe("the full review comment on a PR (739b mutants)", () => {
  it("a passed review whose brief has no criteria shows no Grades section", () => {
    const passed = { _tag: "ReviewPassed", sha: SHA, judged: [{ id: "c1", version: 1 }] } as unknown as Event;
    expect(commentOf(passed, reviewLane(0, []))).toBe("**çırak** · Review passed at aaaaaaa.");
  });

  it("a grade's multi-line criterion is nested so its own numbers do not join the findings list", () => {
    const failed = {
      _tag: "ReviewFailed",
      sha: SHA,
      findings: ["a"],
      rows: [{ id: "c1", version: 1, grade: "fail" }],
    } as unknown as Event;
    const body = commentOf(failed, reviewLane(0, [{ id: "c1", text: "it works:\n1. fast\n2. safe" }]));
    expect(body).toContain("\n- c1 v1 fail: it works:\n  1. fast\n  2. safe");
  });

  it("a one-line passed review on a PR keeps the fix round on the same line", () => {
    const passed = { _tag: "ReviewPassed", sha: SHA } as unknown as Event;
    expect(commentOf(passed, reviewLane(1, []))).toBe("**çırak** · Review passed at aaaaaaa. (fix round 1)");
  });
});
