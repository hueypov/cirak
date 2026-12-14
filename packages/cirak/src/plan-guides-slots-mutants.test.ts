import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { isRuleOf } from "./exam.ts";
import { pointersWords } from "./guides.ts";
import { eventOfPlan, type IntakePack, type PlanForm, planPrompt, planTextOf } from "./intake.ts";

const on = new Set(["App/Models.swift", "README.md"]);
const exists = (path: string) => on.has(path);
const criteria = criteriaOf(["E160B stays a letter", "tests cover it"]);
const good = {
  plan: "- change Models.swift\n- add a test",
  files: [{ path: "./App/Models.swift", new: false }, { path: "Tests/ModelsTests.swift", new: true }],
  covers: [{ criterion: "c1", by: "the regex in Models.swift" }, { criterion: "c2", by: "ModelsTests" }],
  properties: [{ when: "E160B is read", result: "it parses as a code", why: "else additives read as words", behavior: "new", code: [] }],
  noTestsWhy: null,
  api: null,
  exam: [],
  doneWhen: criteria.map((c) => ({ id: c.id, text: c.text })),
  tasks: [{ title: "All of it", criteria: ["c1", "c2"], files: ["App/Models.swift", "Tests/ModelsTests.swift"] }],
};

describe("pointersWords", () => {
  it("gives each pointer its own line, at: why, after a dash", () => {
    expect(pointersWords([{ at: "App/Models.swift", why: "the parser" }, { at: "Tests/ModelsTests.swift", why: "the old tests" }])).toBe(
      "- App/Models.swift: the parser\n- Tests/ModelsTests.swift: the old tests",
    );
  });
});

describe("the Planned event's pointers", () => {
  it("keeps the plan's pointers, trimmed", () => {
    const answer = eventOfPlan({ ...good, pointers: [{ at: " App/Models.swift ", why: " the parser lives there " }] }, criteria, false, { exists, isRule: isRuleOf([]) });
    expect(answer).toHaveProperty("event._tag", "Planned");
    const pointers = "event" in answer && answer.event._tag === "Planned" ? (answer.event as { pointers?: unknown }).pointers : undefined;
    expect(pointers).toEqual([{ at: "App/Models.swift", why: "the parser lives there" }]);
  });
});

describe("planTextOf's open questions and their doubt", () => {
  const formWith = (doubt: string | null): PlanForm => ({
    plan: "Do it.",
    files: [],
    covers: [],
    properties: [],
    noTestsWhy: null,
    api: null,
    exam: [],
    doneWhen: [],
    tasks: [],
    questions: [{ ask: "Keep the old name?", options: [], lean: "yes", why: "users know it", cost: null, sure: null, doubt }],
  });

  it("says no doubt when the doubt is only spaces", () => {
    expect(planTextOf(formWith("   "), criteriaOf(["a works"]))).not.toContain("Doubt:");
  });

  it("trims the doubt it says", () => {
    const text = planTextOf(formWith("  the vendor may rename it  "), criteriaOf(["a works"]));
    expect(text.endsWith("Why: users know it Doubt: the vendor may rename it")).toBe(true);
  });
});

describe("planPrompt's base", () => {
  it("tells the planner its code is at the default branch's tip", () => {
    const pack: IntakePack = { issue: { number: 41, title: "Widget breaks", body: "it breaks" }, rules: [], paths: ["src/a.ts"], morePaths: 0, others: [] };
    expect(planPrompt(pack, criteriaOf(["it works"]), null)).toContain("The code is in your working folder at the default branch's tip.");
  });
});
