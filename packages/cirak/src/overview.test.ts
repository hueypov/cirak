import { describe, expect, it } from "vitest";
import type { Event } from "./lane.ts";
import { overviewOf } from "./overview.ts";

const A = "a".repeat(40);
const spend = (step: string, usd: number, model = "claude:claude-opus-5-5") => ({ step, model, session: null, usd, input: 0, cacheWrite: 0, cacheRead: 0, output: 0 });

describe("overviewOf", () => {
  it("sums outcomes, spend, rounds, stalls, findings by rule and off-model runs", () => {
    const merged: ReadonlyArray<Event> = [
      { _tag: "ReviewFailed", sha: A, findings: ["[bug] a.ts:1 off by one", "c1 not met"] },
      { _tag: "ChecksFailed", sha: A, output: "red" },
      { _tag: "ChecksPassed", sha: A },
      { _tag: "Mutated", sha: A, found: 9, ran: 9, killed: 6, compileErrors: 1, known: 1, survived: [{ mutant: "a.ts:2:1:abcdef", mutator: "X", original: "a", replacement: "b" }] },
      { _tag: "Merged", sha: A },
    ];
    const parked: ReadonlyArray<Event> = [{ _tag: "Stuck", reason: "fixing has stalled: …" }];
    const overview = overviewOf(
      [
        { repo: "o/r", issue: 1, events: merged, spends: [spend("Plan", 0.2), spend("Build", 0.8, "claude-opus-5-5")] },
        { repo: "o/r", issue: 2, events: parked, spends: [spend("Triage", 0.004, "claude:claude-sonnet-5-5")] },
        { repo: "o/r", issue: 3, events: [{ _tag: "NotActionable", reason: "dup" }], spends: [] },
      ],
      new Map([["o/r", [{ issue: 1, at: 1, finding: 1, rule: "bug", as: "fix" as const }]]]),
      { Triage: "claude:claude-haiku-5-5", Plan: "claude:claude-opus-5-5", Build: "claude:claude-opus-5-5" },
    );
    expect(overview.totals).toMatchObject({ lanes: 3, merged: 1, parked: 1, closed: 1, usd: 1, usdPerMerged: 1, fixRounds: 2, stalls: 1, mutants: 2 });
    expect(overview.rules).toEqual([{ repo: "o/r", rule: "bug", found: 1, fix: 1, noise: 0, open: 0, mode: "advise" }]);
    expect(overview.offModel).toEqual([{ step: "Triage", model: "claude:claude-sonnet-5-5", runs: 1 }]);
  });
});
