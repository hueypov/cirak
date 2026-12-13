import { describe, expect, it } from "vitest";
import { eventOfPlan, eventOfTriage, type IntakePack, planPrompt, triagePrompt } from "./intake.ts";

const pack: IntakePack = {
  issue: { number: 2, title: "Add unit tests", body: "for matching" },
  rules: [{ file: "AGENTS.md", text: "Swift only." }],
  paths: ["App/Models.swift", "README.md"],
  morePaths: 0,
};

describe("prompts", () => {
  it("hand over the issue, the rules and the file list", () => {
    for (const text of [triagePrompt(pack), planPrompt(pack, ["tests pass"], null)]) {
      for (const part of ["Add unit tests", "for matching", "Swift only.", "App/Models.swift"]) expect(text).toContain(part);
    }
    expect(planPrompt(pack, ["tests pass"], "smaller please")).toContain("smaller please");
  });
});

describe("eventOfTriage", () => {
  it("takes an actionable form with 1–6 lines, or a reason", () => {
    expect(eventOfTriage({ actionable: true, doneWhen: [" a ", ""], reason: null })).toEqual({ event: { _tag: "Triaged", doneWhen: ["a"] } });
    expect(eventOfTriage({ actionable: false, doneWhen: [], reason: "dup of #1" })).toEqual({ event: { _tag: "NotActionable", reason: "dup of #1" } });
  });

  it("refuses an empty, too long or reasonless form", () => {
    expect(eventOfTriage({ actionable: true, doneWhen: [], reason: null })).toHaveProperty("refused");
    expect(eventOfTriage({ actionable: true, doneWhen: ["1", "2", "3", "4", "5", "6", "7"], reason: null })).toHaveProperty("refused");
    expect(eventOfTriage({ actionable: false, doneWhen: [], reason: " " })).toHaveProperty("refused");
    expect(eventOfTriage({ actionable: "yes" })).toHaveProperty("refused");
  });
});

describe("eventOfPlan", () => {
  it("takes a plan and refuses an empty or sprawling one", () => {
    expect(eventOfPlan({ plan: "- change a\n" })).toEqual({ event: { _tag: "Planned", plan: "- change a" } });
    expect(eventOfPlan({ plan: "  " })).toHaveProperty("refused");
    expect(eventOfPlan({ plan: "x\n".repeat(80) })).toHaveProperty("refused");
  });
});
