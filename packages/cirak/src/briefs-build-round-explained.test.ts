import { describe, expect, it } from "vitest";
import { briefOf, followUpOf } from "./briefs.ts";
import { type Config, defaults } from "./config.ts";
import { criteriaOf } from "./criteria.ts";

const repo = { owner: "o", name: "r" };
const brief = { criteria: criteriaOf(["it works"]), plan: "do it", tasks: [], deviations: [], properties: [], api: null, tests: null };
const fixAt = (round: number) =>
  ({ _tag: "Fix", brief, pr: 7, round, opens: [], task: null, problem: { from: "review", findings: ["a.ts:1 — x — y"] } }) as const;
const same: Config = {
  ...defaults,
  rounds: 3,
  agents: { ...defaults.agents, build: { ...defaults.agents.build, model: "claude:claude-opus-5-5" }, fix: { ...defaults.agents.fix, model: "claude:claude-opus-5-5" } },
};
const info = { title: "Names", body: "Some words", url: "https://github.com/o/r/issues/3", open: true };

/** Every round number the text states, "build round N" included. */
const allRounds = (text: string): ReadonlyArray<number> => [...text.matchAll(/\bround (\d+)/gi)].map((m) => Number(m[1]));

/** Sentences (or lines) of the text. */
const sentences = (text: string): ReadonlyArray<string> => text.split(/(?<=[.!?])\s+|\n/);

describe("the build-round count in a fix prompt", () => {
  it("explains how the build-round count relates to the fix round, or states only one round count", () => {
    for (const round of [1, 2]) {
      const lane = fixAt(round);
      const texts = [briefOf(lane, repo, 3, info, same, []), followUpOf(lane, repo, 3, same, []).followUp!.message];
      for (const text of texts) {
        expect(text).not.toContain("<!--");
        const distinct = new Set(allRounds(text));
        if (distinct.size <= 1) continue;
        // Two different round counts are shown: some sentence that names the build round must say how it
        // relates to the fixes (the build is round 1, each fix adds one).
        const explained = sentences(text).some((s) => /build round/i.test(s) && /\bfix/i.test(s));
        expect(explained, `round ${round} prompt states rounds ${[...distinct].join(", ")} with no explanation:\n${text}`).toBe(true);
      }
    }
  });
});
