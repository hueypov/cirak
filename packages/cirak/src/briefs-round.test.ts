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

/**
 * The round numbers a prompt states. A count that is explicitly labelled as tea's build-round count ("build round N")
 * is a different count and so is left out; every other "round N" must agree.
 */
const roundsIn = (text: string): ReadonlyArray<number> =>
  [...text.matchAll(/(?<!build )\bround (\d+)/gi)].map((m) => Number(m[1]));

describe("a fix prompt's round count", () => {
  it("gives one consistent round number in a Fix brief and its follow-up", () => {
    for (const round of [1, 2]) {
      const lane = fixAt(round);
      const texts = [briefOf(lane, repo, 3, info, same, []), followUpOf(lane, repo, 3, same, []).followUp!.message];
      for (const text of texts) {
        const rounds = roundsIn(text);
        expect(rounds.length).toBeGreaterThan(0);
        expect(new Set(rounds)).toEqual(new Set([round]));
      }
    }
  });
});
