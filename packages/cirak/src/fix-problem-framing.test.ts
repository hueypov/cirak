import { describe, expect, it } from "vitest";
import { briefOf, followUpOf } from "./briefs.ts";
import { type Config, defaults } from "./config.ts";
import { criteriaOf } from "./criteria.ts";

const repo = { owner: "o", name: "r" };
const info = { title: "Names", body: "", url: "https://github.com/o/r/issues/3", open: true };
const brief = { criteria: criteriaOf(["it works"]), plan: "do it", tasks: [], deviations: [], properties: [], api: null, tests: null };
const same: Config = {
  ...defaults,
  agents: {
    ...defaults.agents,
    build: { ...defaults.agents.build, model: "claude:claude-opus-5-5" },
    fix: { ...defaults.agents.fix, model: "claude:claude-opus-5-5" },
  },
};

const fixOf = (problem: unknown) =>
  ({ _tag: "Fix", brief, pr: 7, round: 1, opens: [], task: null, problem }) as unknown as Parameters<typeof briefOf>[0];

const notReview = [
  ["checks", { from: "checks", output: "FAIL a.test.ts" }],
  ["ci", { from: "ci", output: "job test failed" }],
  ["main", { from: "main", files: ["a.ts"] }],
] as const;

/** The wording that frames a problem as a reviewer's claim the fixer may dispute and leave alone. */
const disputeWording = [/Each of these is a claim/i, /reviewer can be wrong/i, /leave that code alone/i];

describe("a Fix prompt for a problem that is not a review finding", () => {
  it("does not frame checks, CI or merge-conflict problems as a reviewer's claim to reproduce or leave alone", () => {
    for (const [from, problem] of notReview) {
      const lane = fixOf(problem);
      const texts = [briefOf(lane, repo, 3, info, same, []), followUpOf(lane, repo, 3, same, []).followUp?.message ?? ""];
      for (const text of texts) {
        expect(text.length, from).toBeGreaterThan(0);
        for (const wording of disputeWording) expect(text, `${from}: ${wording}`).not.toMatch(wording);
      }
    }
    // A review finding keeps the reproduce-first wording.
    const review = briefOf(fixOf({ from: "review", findings: ["a.ts:1 — x — y"] }), repo, 3, info, same, []);
    expect(review).toMatch(/reproduce/i);
  });
});
