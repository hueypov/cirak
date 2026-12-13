import { describe, expect, it } from "vitest";
import { eventOfPlan, eventOfTriage, type IntakePack, planPrompt, triagePrompt } from "./intake.ts";

const pack: IntakePack = {
  issue: { number: 2, title: "Add unit tests", body: "for matching" },
  rules: [{ file: "AGENTS.md", text: "Swift only." }],
  paths: ["App/Models.swift", "README.md"],
  morePaths: 0,
  others: [{ number: 5, title: "Match names too", open: false }],
};

describe("prompts", () => {
  it("hand over the issue, the rules and the file list", () => {
    for (const text of [triagePrompt(pack), planPrompt(pack, ["tests pass"], null)]) {
      for (const part of ["Add unit tests", "for matching", "Swift only.", "App/Models.swift"]) expect(text).toContain(part);
    }
    expect(planPrompt(pack, ["tests pass"], "smaller please")).toContain("smaller please");
    for (const text of [triagePrompt(pack), planPrompt(pack, ["tests pass"], null)]) expect(text).toContain("Never write a done-when line or a plan step about branches");
  });
});

describe("eventOfTriage", () => {
  it("takes an actionable form with 1–6 lines, or a reason", () => {
    expect(eventOfTriage({ actionable: true, doneWhen: [" a ", ""], reason: null, duplicateOf: null }, [])).toEqual({ event: { _tag: "Triaged", doneWhen: ["a"] } });
    expect(eventOfTriage({ actionable: false, doneWhen: [], reason: "dup of #1", duplicateOf: null }, [])).toEqual({ event: { _tag: "NotActionable", reason: "dup of #1" } });
  });

  it("refuses an empty, too long or reasonless form", () => {
    expect(eventOfTriage({ actionable: true, doneWhen: [], reason: null, duplicateOf: null }, [])).toHaveProperty("refused");
    expect(eventOfTriage({ actionable: true, doneWhen: ["1", "2", "3", "4", "5", "6", "7"], reason: null, duplicateOf: null }, [])).toHaveProperty("refused");
    expect(eventOfTriage({ actionable: false, doneWhen: [], reason: " ", duplicateOf: null }, [])).toHaveProperty("refused");
    expect(eventOfTriage({ actionable: "yes" }, [])).toHaveProperty("refused");
  });
});

describe("duplicates", () => {
  it("shows triage the other issues", () => {
    expect(triagePrompt(pack)).toContain("#5 (closed) Match names too");
    expect(planPrompt(pack, ["x"], null)).not.toContain("Match names too");
  });

  it("closes a duplicate of a listed issue, and refuses an unknown or actionable one", () => {
    const others = pack.others;
    expect(eventOfTriage({ actionable: false, doneWhen: [], reason: "same change", duplicateOf: 5 }, others)).toEqual({
      event: { _tag: "NotActionable", reason: "duplicate of #5 (Match names too): same change" },
    });
    expect(eventOfTriage({ actionable: false, doneWhen: [], reason: null, duplicateOf: 9 }, others)).toHaveProperty("refused");
    expect(eventOfTriage({ actionable: true, doneWhen: ["a"], reason: null, duplicateOf: 5 }, others)).toHaveProperty("refused");
  });
});

describe("eventOfPlan", () => {
  const on = new Set(["App/Models.swift", "README.md"]);
  const exists = (path: string) => on.has(path);
  const doneWhen = ["E160B stays a letter", "tests cover it"];
  const good = {
    plan: "- change Models.swift\n- add a test",
    files: [{ path: "./App/Models.swift", new: false }, { path: "Tests/ModelsTests.swift", new: true }],
    covers: [{ line: 1, by: "the regex in Models.swift" }, { line: 2, by: "ModelsTests" }],
    tests: ["E160B parses as a code"],
    noTestsWhy: null,
    tasks: [{ title: "All of it", lines: [1, 2], files: ["App/Models.swift", "Tests/ModelsTests.swift"] }],
  };
  const problems = (form: object) => {
    const answer = eventOfPlan(form, doneWhen, exists);
    return "refused" in answer ? answer.refused : "";
  };

  it("takes a plan that passes, and shows what covers each line", () => {
    const answer = eventOfPlan(good, doneWhen, exists);
    expect(answer).toHaveProperty("event._tag", "Planned");
    const plan = "event" in answer && answer.event._tag === "Planned" ? answer.event.plan : "";
    expect(plan).toContain("- change Models.swift");
    expect(plan).toContain("1. E160B stays a letter — the regex in Models.swift");
  });

  it("refuses a line nothing covers, and a cover for a line that is not there", () => {
    const text = problems({ ...good, covers: [{ line: 1, by: "x" }, { line: 5, by: "y" }] });
    expect(text).toContain("done-when line 2");
    expect(text).toContain("line 5, but there are only 2");
  });

  it("refuses a missing file, and a new one that already exists", () => {
    const text = problems({ ...good, files: [{ path: "App/Gone.swift", new: false }, { path: "README.md", new: true }] });
    expect(text).toContain("App/Gone.swift is not on the default branch");
    expect(text).toContain("README.md is marked new");
    expect(problems({ ...good, files: [] })).toContain("files is empty");
  });

  it("needs a test, or a reason for none", () => {
    expect(problems({ ...good, tests: [] })).toContain("tests is empty");
    expect(eventOfPlan({ ...good, tests: [], noTestsWhy: "docs only" }, doneWhen, exists)).toHaveProperty("event");
  });

  it("keeps one task as a plain plan, and shows a split's tasks", () => {
    const one = eventOfPlan(good, doneWhen, exists);
    expect(one).toHaveProperty("event._tag", "Planned");
    expect("event" in one && "tasks" in one.event).toBe(false);
    const two = eventOfPlan(
      {
        ...good,
        tasks: [
          { title: "Model", lines: [1], files: ["App/Models.swift"] },
          { title: "Tests", lines: [2], files: ["./Tests/ModelsTests.swift"] },
        ],
      },
      doneWhen,
      exists,
    );
    expect(two).toMatchObject({ event: { tasks: [{ title: "Model" }, { title: "Tests", files: ["Tests/ModelsTests.swift"] }] } });
    const plan = "event" in two && two.event._tag === "Planned" ? two.event.plan : "";
    expect(plan).toContain("1. Model (done-when 1)");
  });

  it("refuses tasks that miss a line or a file, name strangers, or are too many", () => {
    const text = problems({ ...good, tasks: [{ title: "Model", lines: [1, 9], files: ["App/Models.swift", "x.ts"] }] });
    expect(text).toContain("No task does done-when line 2");
    expect(text).toContain("No task changes Tests/ModelsTests.swift");
    expect(text).toContain("x.ts, which is not in files");
    expect(text).toContain("done-when line 9");
    expect(problems({ ...good, tasks: [] })).toContain("tasks is empty");
    expect(problems({ ...good, tasks: Array.from({ length: 5 }, () => good.tasks[0]) })).toContain("at most 4 tasks");
  });

  it("lists every problem at once, and refuses an empty, sprawling or ill-shaped form", () => {
    const text = problems({ ...good, plan: "x\n".repeat(80), tests: [], covers: [] });
    expect(text.split("\n- ").length).toBeGreaterThanOrEqual(4);
    expect(problems({ ...good, plan: "  " })).toContain("empty");
    expect(problems({ plan: "only this" })).toContain("does not fit");
  });
});
