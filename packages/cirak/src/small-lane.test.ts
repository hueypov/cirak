import { describe, expect, it } from "vitest";
import { briefOf, followUpOf } from "./briefs.ts";
import { type Config, defaults } from "./config.ts";
import { apply, type Event, fold, isOwners, Refused, type Rules } from "./lane.ts";
import { overviewOf } from "./overview.ts";
import { type ReviewPack, reviewPrompt } from "./review.ts";

const rules: Rules = { rounds: 1, askBeforeShip: false, testsFirst: true, mutation: true };
const A = "a".repeat(40);
const property = (n: number) => ({ id: `p${n}`, when: "w", result: "r", why: "y", behavior: "new" as const, code: [] });
const planned = (count: number, small: boolean): ReadonlyArray<Event> => [
  { _tag: "Triaged", doneWhen: ["x"] },
  { _tag: "Planned", plan: "p", size: { small, why: "one line" }, properties: [property(1), ...Array.from({ length: count - 1 }, (_, i) => property(i + 2))] },
];
const same: Config = { ...defaults, agents: { ...defaults.agents, fix: defaults.agents.build } };
const info = { title: "t", body: "b", url: "u", open: true };
const repo = { owner: "o", name: "r" };

describe("a small lane", () => {
  it("follows the owner's word on size, within the limits", () => {
    expect(apply(fold(planned(2, false), rules), { _tag: "PlanApproved", size: "small" }, rules)).toMatchObject({ _tag: "Build", brief: { small: true } });
    expect(() => apply(fold(planned(6, false), rules), { _tag: "PlanApproved", size: "small" }, rules)).toThrow(Refused);
  });

  it("says in the plan the builder reads when the owner changed the size, and only then", () => {
    const planFor = (small: boolean, size: "small" | "full") => {
      const lane = apply(fold(planned(2, small), rules), { _tag: "PlanApproved", size }, { ...rules, testsFirst: false });
      return lane._tag === "Build" ? lane.brief.plan : null;
    };
    expect(planFor(true, "full")).toMatch(/changed the size to full[^]*\n\np$/);
    expect(planFor(false, "small")).toMatch(/changed the size to small[^]*\n\np$/);
    expect(planFor(true, "small")).toBe("p");
    expect(planFor(false, "full")).toBe("p");
  });

  it("tells the builder, the fixer and the follow-up to write the tests, and a full lane's builder not", () => {
    const build = fold([...planned(1, true), { _tag: "PlanApproved" }], rules);
    const fix = fold([...planned(1, true), { _tag: "PlanApproved" }, { _tag: "Built" }, { _tag: "ChecksPassed", sha: A }, { _tag: "ReviewFailed", sha: A, findings: ["f"] }], rules);
    const full = fold([...planned(1, true), { _tag: "PlanApproved", size: "full" }], { ...rules, testsFirst: false });
    if (build._tag !== "Build" || fix._tag !== "Fix" || full._tag !== "Build") throw new Error("not at an agent step");
    const own = "Write the few tests the change needs yourself";
    expect(briefOf(build, repo, 3, info, same, [])).toContain(own);
    expect(briefOf(fix, repo, 3, info, same, [])).toContain(own);
    expect(followUpOf(fix, repo, 3, same, []).followUp?.message).toContain(own);
    expect(briefOf(full, repo, 3, info, same, [])).not.toContain(own);
  });

  it("tells the reviewer that no test writer ran, only when the issue is small", () => {
    const pack: ReviewPack = {
      issue: { number: 3, title: "t", body: "b" }, change: "PR #7", head: A, criteria: [], plan: "p", deviations: [], decisions: [],
      checks: [], files: [], diff: "", rules: [], rubrics: [], noise: [],
    };
    expect(reviewPrompt({ ...pack, small: true })).toContain("no test writer ran");
    expect(reviewPrompt(pack)).not.toContain("no test writer ran");
  });
});

describe("a lane's minutes", () => {
  it("shows null with no times, and counts a review's own redo of the rule changes as work", () => {
    const events: ReadonlyArray<Event> = [{ _tag: "Triaged", doneWhen: ["x"] }];
    expect(overviewOf([{ repo: "o/r", issue: 3, events, spends: [] }], new Map(), {}).lanes).toMatchObject([{ workedMinutes: null, waitedMinutes: null }]);
    expect(isOwners({ _tag: "ExamRedo", note: "n" })).toBe(false);
    expect(isOwners({ _tag: "ExamRedo", note: "n", owner: true })).toBe(true);
  });
});
