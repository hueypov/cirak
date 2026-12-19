import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import type { Event } from "./lane.ts";
import { noiseOf, type Rating } from "./ratings.ts";
import { type ReviewPack, reviewPrompt } from "./review.ts";
import { rubricFor } from "./rubric.ts";

// The owner's noise ratings on this lane are shown to the next reviewer (issue #62).

const sha = "c".repeat(40);
const none = () => null;
const fixText = "[bug] src/lock.ts:10 — the lease never expires — shows: ran it — wants: an expired lease frees the lane";
const noiseText = "[tests-prove-it] src/lock.ts:20 — the test could assert the exact message — shows: read it — wants: the whole message";
const events = [{ _tag: "ReviewFailed", sha, findings: [fixText, noiseText] }] as unknown as ReadonlyArray<Event>;

const pack = (noise: ReadonlyArray<string>): ReviewPack =>
  ({
    issue: { number: 3, title: "Free a lane when its lease runs out", body: "body" },
    change: "PR #13",
    head: sha,
    criteria: criteriaOf(["an expired lease frees the lane"]),
    plan: "the plan",
    deviations: [],
    decisions: [],
    checks: ["build"],
    files: [{ path: "src/lock.ts", added: 3, removed: 1, kind: "code" }],
    diff: "+const x = 1\n",
    rules: [],
    rubrics: [rubricFor("code", none)],
    noise,
  }) as ReviewPack;

describe("noise from this lane", () => {
  it("p5: the review prompt lists the point rated noise and not the one rated fix", () => {
    const ratings: ReadonlyArray<Rating> = [
      { issue: 3, at: 1, finding: 1, rule: "bug", as: "fix" },
      { issue: 3, at: 1, finding: 2, rule: "tests-prove-it", as: "noise" },
    ];
    const noise = noiseOf(3, events, ratings);
    const text = reviewPrompt(pack(noise));
    expect(text).toContain(noiseText);
    expect(text).not.toContain(fixText);
  });

  it("p6: a noise rating from another issue's lane is not given to this lane's reviewer", () => {
    const ratings: ReadonlyArray<Rating> = [
      { issue: 3, at: 1, finding: 1, rule: "bug", as: "noise" },
      { issue: 7, at: 1, finding: 2, rule: "tests-prove-it", as: "noise" },
    ];
    expect(noiseOf(3, events, ratings)).toEqual([fixText]);
    expect(noiseOf(3, events, [{ issue: 7, at: 1, finding: 2, rule: "tests-prove-it", as: "noise" }])).toEqual([]);
  });
});
