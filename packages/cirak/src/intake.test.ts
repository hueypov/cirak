import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { isRuleOf } from "./exam.ts";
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
    for (const text of [triagePrompt(pack), planPrompt(pack, criteriaOf(["tests pass"]), null)]) {
      for (const part of ["Add unit tests", "for matching", "Swift only.", "App/Models.swift"]) expect(text).toContain(part);
    }
    expect(planPrompt(pack, criteriaOf(["tests pass"]), "smaller please")).toContain("smaller please");
    for (const text of [triagePrompt(pack), planPrompt(pack, criteriaOf(["tests pass"]), null)]) expect(text).toContain("Never write a done-when line or a plan step about branches");
  });
});

const triage = (form: object, others: IntakePack["others"] = pack.others) =>
  eventOfTriage({ answer: "yes", doneWhen: [], rule: null, reason: null, duplicateOf: null, question: null, options: [], ...form }, others);

describe("eventOfTriage", () => {
  it("takes a yes with 1–6 lines", () => {
    expect(triage({ doneWhen: [" a ", ""] })).toEqual({ event: { _tag: "Triaged", doneWhen: ["a"] } });
    expect(triage({ doneWhen: [] })).toHaveProperty("refused");
    expect(triage({ doneWhen: ["1", "2", "3", "4", "5", "6", "7"] })).toHaveProperty("refused");
  });

  it("takes a no only under one of the bar's rules, opening with its words", () => {
    expect(triage({ answer: "no", rule: "already_fixed", reason: "#12 did it" })).toEqual({
      event: { _tag: "NotActionable", rule: "already_fixed", reason: "superseded: already fixed on the default branch. #12 did it" },
    });
    expect(triage({ answer: "no", rule: "because", reason: "x" })).toHaveProperty("refused");
    expect(triage({ answer: "no", rule: null, reason: "x" })).toHaveProperty("refused");
    expect(triage({ answer: "no", rule: "not_work", reason: " " })).toHaveProperty("refused");
  });

  it.each(["\n", "\r\n", "\r"])("takes a no's reason only in one line (%j)", (br) => {
    expect(triage({ answer: "no", rule: "already_fixed", reason: `#12 did it${br}and #13 too` })).toEqual({ refused: expect.stringContaining("one line") });
    expect(triage({ answer: "no", rule: "already_fixed", reason: `${br}#12 did it${br}` })).toEqual({
      event: { _tag: "NotActionable", rule: "already_fixed", reason: "superseded: already fixed on the default branch. #12 did it" },
    });
  });

  it("takes an ask only with its question and at least two options", () => {
    expect(triage({ answer: "ask", question: "Who are the users?", options: ["cooks", " shops ", ""] })).toEqual({
      event: { _tag: "Asked", question: "Who are the users?", options: ["cooks", "shops"] },
    });
    expect(triage({ answer: "ask", question: "Who?", options: ["cooks"] })).toMatchObject({ refused: expect.stringContaining("answer \"yes\"") });
    expect(triage({ answer: "ask", question: null, options: ["a", "b"] })).toHaveProperty("refused");
    expect(triage({ answer: "maybe" })).toHaveProperty("refused");
  });
});

describe("duplicates", () => {
  it("shows triage the other issues, the bar, and what the owner answered", () => {
    expect(triagePrompt(pack)).toContain("#5 (closed) Match names too");
    expect(triagePrompt(pack)).toContain("`settled_no`");
    expect(triagePrompt(pack)).toContain("Not now is not no.");
    expect(triagePrompt(pack)).toContain("`already_fixed`: The issue asks for a fix or bump that a merged change on the default branch already made. This often means it was filed from an old checkout or against an older pinned tool. Use it only when the issue itself shows it.");
    expect(triagePrompt(pack, [{ question: "Who?", answer: "Cooks" }])).toContain("Q: Who?\nA: Cooks");
    expect(planPrompt(pack, criteriaOf(["x"]), null)).not.toContain("Match names too");
  });

  it("closes a duplicate of a listed issue, and refuses an unknown one", () => {
    expect(triage({ answer: "duplicate", reason: "same change", duplicateOf: 5 })).toEqual({
      event: { _tag: "NotActionable", rule: "duplicate", reason: "duplicate of #5 (Match names too): same change" },
    });
    expect(triage({ answer: "duplicate", reason: null, duplicateOf: 9 })).toHaveProperty("refused");
    expect(triage({ answer: "duplicate", reason: null, duplicateOf: null })).toHaveProperty("refused");
    expect(triage({ answer: "no", rule: "duplicate", reason: "x" })).toHaveProperty("refused");
  });

  it.each(["\n", "\r\n", "\r"])("takes a duplicate's reason only in one line (%j)", (br) => {
    expect(triage({ answer: "duplicate", reason: `same change${br}same files`, duplicateOf: 5 })).toEqual({ refused: expect.stringContaining("one line") });
    expect(triage({ answer: "duplicate", reason: `${br}same change${br}`, duplicateOf: 5 })).toEqual({
      event: { _tag: "NotActionable", rule: "duplicate", reason: "duplicate of #5 (Match names too): same change" },
    });
  });

  it("takes a duplicate with no reason, naming only the other issue", () => {
    expect(triage({ answer: "duplicate", reason: null, duplicateOf: 5 })).toEqual({
      event: { _tag: "NotActionable", rule: "duplicate", reason: "duplicate of #5 (Match names too)" },
    });
  });
});

describe("eventOfPlan", () => {
  const on = new Set(["App/Models.swift", "README.md"]);
  const exists = (path: string) => on.has(path);
  const criteria = criteriaOf(["E160B stays a letter", "tests cover it"]);
  const asGiven = criteria.map((c) => ({ id: c.id, text: c.text }));
  const good = {
    plan: "- change Models.swift\n- add a test",
    files: [{ path: "./App/Models.swift", new: false }, { path: "Tests/ModelsTests.swift", new: true }],
    covers: [{ criterion: "c1", by: "the regex in Models.swift" }, { criterion: "c2", by: "ModelsTests" }],
    properties: [
      { when: "E160B is read", result: "it parses as a code", why: "else additives read as words", behavior: "new", code: [] },
      { when: "a plain word is read", result: "it stays a word", why: "else words break", behavior: "existing", code: [{ file: "App/Models.swift", name: "parse" }] },
    ],
    noTestsWhy: null,
    api: null,
    exam: [],
    doneWhen: asGiven,
    tasks: [{ title: "All of it", criteria: ["c1", "c2"], files: ["App/Models.swift", "Tests/ModelsTests.swift"] }],
  };
  const plan = (form: object, ownerAsked = false) => eventOfPlan(form, criteria, ownerAsked, { exists, isRule: isRuleOf([]) });
  const problems = (form: object, ownerAsked = false) => {
    const answer = plan(form, ownerAsked);
    return "refused" in answer ? answer.refused : "";
  };

  it("shows the plan's open questions and gaps to the owner", () => {
    const question = { ask: "Name it Foo?", options: ["Foo", "Bar"], lean: "Foo", why: "users say Foo", cost: null, sure: 70, doubt: "ask a user" };
    const answer = plan({ ...good, questions: [question], gaps: ["the notes say nothing on names"] });
    const text = "event" in answer && answer.event._tag === "Planned" ? answer.event.plan : "";
    expect(text).toContain("- Name it Foo? Options: Foo; Bar. Lean: Foo. Why: users say Foo Sure: 70%. Doubt: ask a user");
    expect(text).toContain("**Gaps** the planner found\n\n- the notes say nothing on names");
  });

  it("takes a plan that passes, and shows what covers each line by id", () => {
    const answer = plan(good);
    expect(answer).toHaveProperty("event._tag", "Planned");
    const text = "event" in answer && answer.event._tag === "Planned" ? answer.event.plan : "";
    expect(text).toContain("- change Models.swift");
    expect(text).toContain("- `c1 v1` E160B stays a letter — the regex in Models.swift");
    expect("event" in answer && "criteria" in answer.event).toBe(false);
  });

  it("refuses a line nothing covers, and a cover for an unknown id", () => {
    const text = problems({ ...good, covers: [{ criterion: "c1", by: "x" }, { criterion: "c5", by: "y" }] });
    expect(text).toContain("Nothing in covers does c2");
    expect(text).toContain("c5, which is not a done-when id");
  });

  it("refuses a missing file, and a new one that already exists", () => {
    const text = problems({ ...good, files: [{ path: "App/Gone.swift", new: false }, { path: "README.md", new: true }] });
    expect(text).toContain("App/Gone.swift is not on the default branch");
    expect(text).toContain("README.md is marked new");
    expect(problems({ ...good, files: [] })).toContain("files is empty");
  });

  it("needs properties, or a reason for none, and numbers them p1…", () => {
    expect(problems({ ...good, properties: [] })).toContain("properties is empty");
    expect(plan({ ...good, properties: [], noTestsWhy: "docs only" })).toHaveProperty("event");
    expect(plan({ ...good, properties: [], noTestsWhy: "docs only" })).not.toHaveProperty("event.properties");
    expect(plan({ ...good, api: "export const parse: (s: string) => Code" })).toMatchObject({
      event: { properties: [{ id: "p1", behavior: "new" }, { id: "p2", behavior: "existing", code: [{ file: "App/Models.swift", name: "parse" }] }], api: "export const parse: (s: string) => Code" },
    });
    const text = "event" in plan(good) ? (plan(good) as { event: { plan: string } }).event.plan : "";
    expect(text).toContain("- p1 (new): when E160B is read, it parses as a code.");
  });

  it("lands rule changes first, and keeps rule files out of the build", () => {
    const exam = [{ path: "./AGENTS.md", change: "say how tests are named", why: "the writer needs it" }];
    expect(plan({ ...good, exam })).toMatchObject({ event: { exam: [{ path: "AGENTS.md", change: "say how tests are named" }] } });
    expect(problems({ ...good, exam: [{ path: "App/Models.swift", change: "x", why: "y" }] })).toContain("App/Models.swift is not a rule file");
    expect(problems({ ...good, exam: [...exam, ...exam] })).toContain("AGENTS.md is in exam twice");
    expect(problems({ ...good, files: [...good.files, { path: "CLAUDE.md", new: true }] })).toContain("CLAUDE.md judges the work");
  });

  it("refuses an existing property with no code, and one that checks a file nowhere", () => {
    const [first, second] = good.properties;
    expect(problems({ ...good, properties: [first, { ...second, code: [] }] })).toContain("Property 2 is existing");
    expect(problems({ ...good, properties: [{ ...first, code: [{ file: "App/Gone.swift", name: "x" }] }, second] })).toContain("App/Gone.swift, which is neither");
  });

  it("changes the done-when list only when the owner asked, keeping ids and bumping versions", () => {
    const reworded = { ...good, doneWhen: [{ id: "c1", text: "E160B is never read as B" }, asGiven[1]!, { id: null, text: "a new line" }], covers: [...good.covers, { criterion: "c3", by: "z" }], tasks: [{ ...good.tasks[0]!, criteria: ["c1", "c2", "c3"] }] };
    expect(problems(reworded)).toContain("only the owner's note can change them");
    expect(plan(reworded, true)).toMatchObject({
      event: { criteria: [{ id: "c1", version: 2, text: "E160B is never read as B" }, { id: "c2", version: 1 }, { id: "c3", version: 1, text: "a new line" }] },
    });
    expect(problems({ ...good, doneWhen: [{ id: "c9", text: "x" }] }, true)).toContain("c9 is not one of the done-when ids");
  });

  it("keeps one task as a plain plan, and shows a split's tasks", () => {
    const one = plan(good);
    expect("event" in one && "tasks" in one.event).toBe(false);
    const two = plan({
      ...good,
      properties: good.properties.map((p, i) => ({ ...p, task: i + 1 })),
      tasks: [
        { title: "Model", criteria: ["c1"], files: ["App/Models.swift"] },
        { title: "Tests", criteria: ["c2"], files: ["./Tests/ModelsTests.swift"] },
      ],
    });
    expect(two).toMatchObject({ event: { tasks: [{ title: "Model" }, { title: "Tests", files: ["Tests/ModelsTests.swift"] }] } });
    const text = "event" in two && two.event._tag === "Planned" ? two.event.plan : "";
    expect(text).toContain("1. Model (c1)");
  });

  it("refuses tasks that miss a line or a file, name strangers, or are too many", () => {
    const text = problems({ ...good, tasks: [{ title: "Model", criteria: ["c1", "c9"], files: ["App/Models.swift", "x.ts"] }] });
    expect(text).toContain("No task does c2");
    expect(text).toContain("No task changes Tests/ModelsTests.swift");
    expect(text).toContain("x.ts, which is not in files");
    expect(text).toContain("names c9");
    expect(problems({ ...good, tasks: [] })).toContain("tasks is empty");
    expect(problems({ ...good, tasks: Array.from({ length: 5 }, () => good.tasks[0]) })).toContain("at most 4 tasks");
  });

  it("lists every problem at once, and refuses an empty, sprawling or ill-shaped form", () => {
    const text = problems({ ...good, plan: "x\n".repeat(80), properties: [], covers: [] });
    expect(text.split("\n- ").length).toBeGreaterThanOrEqual(4);
    expect(problems({ ...good, plan: "  " })).toContain("empty");
    expect(problems({ plan: "only this" })).toContain("does not fit");
  });
});
