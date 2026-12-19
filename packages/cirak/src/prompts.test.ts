import { describe, expect, it } from "vitest";
import { briefOf, followUpOf } from "./briefs.ts";
import { type Config, defaults } from "./config.ts";
import { criteriaOf } from "./criteria.ts";
import { examPrompt } from "./exam.ts";
import { type IntakePack, planPrompt, triagePrompt } from "./intake.ts";
import { mutantsPrompt } from "./mutation.ts";
import { type Brief, BRIEF_NAMES, type BriefName, fillBrief, loadBrief } from "./prompts.ts";
import { type ReviewPack, reviewPrompt } from "./review.ts";
import { rubricFor } from "./rubric.ts";
import { writerPrompt } from "./testwriter.ts";

/** tea's step for each brief (program.ts:724-733). */
const TEA_STEP: Record<BriefName, string> = {
  triage: "triage",
  plan: "plan",
  exam: "exam",
  "test-writer": "test_writer",
  "test-writer-mutants": "test_writer",
  build: "build",
  review: "review",
};

const placeholders = (body: string): ReadonlyArray<string> => [...body.matchAll(/\{([A-Za-z_][A-Za-z0-9_-]*)\}/g)].map((m) => m[1]!);

describe("loadBrief", () => {
  it("loads every brief with tea's step, an answer, slots and a body", () => {
    expect([...BRIEF_NAMES].sort()).toEqual(Object.keys(TEA_STEP).sort());
    for (const name of BRIEF_NAMES) {
      const brief = loadBrief(name);
      expect(brief.name).toBe(name);
      expect(brief.step).toBe(TEA_STEP[name]);
      expect(brief.answer.trim()).not.toBe("");
      expect(Object.keys(brief.slots).length).toBeGreaterThan(0);
      expect(brief.body.trim()).not.toBe("");
    }
  });

  it("uses exactly the frontmatter's slots in the body, and strips every HTML comment", () => {
    for (const name of BRIEF_NAMES) {
      const brief = loadBrief(name);
      const keys = Object.keys(brief.slots);
      const used = new Set(placeholders(brief.body).filter((p) => keys.includes(p)));
      expect([...used].sort(), name).toEqual([...keys].sort());
      expect(brief.body, name).not.toContain("<!--");
      expect(brief.body, name).not.toContain("-->");
    }
  });
});

describe("fillBrief", () => {
  const made: Brief = {
    name: "build",
    step: "build",
    answer: "report",
    slots: { ticket: "the issue", round: "the round" },
    body: 'Work on {ticket}, round {round}; again {ticket}.\nFinish with {"_tag":"Stuck"} or {other}.',
  };

  it("replaces every slot and leaves other braces as they are", () => {
    expect(fillBrief(made, { ticket: "#3", round: "2" })).toBe('Work on #3, round 2; again #3.\nFinish with {"_tag":"Stuck"} or {other}.');
    for (const name of BRIEF_NAMES) {
      const brief = loadBrief(name);
      const values = Object.fromEntries(Object.keys(brief.slots).map((k, i) => [k, `VALUE-${i}-OF-${k.toUpperCase()}`]));
      const text = fillBrief(brief, values);
      for (const [k, v] of Object.entries(values)) {
        expect(text, name).toContain(v);
        expect(text, name).not.toContain(`{${k}}`);
      }
    }
  });

  it("throws, naming the slot, when a value is missing or unknown", () => {
    expect(() => fillBrief(made, { ticket: "#3" })).toThrow(/round/);
    expect(() => fillBrief(made, { ticket: "#3", round: "2", zzzextra: "x" })).toThrow(/zzzextra/);
  });
});

describe("prompt functions", () => {
  const repo = { owner: "o", name: "r" };
  const same: Config = {
    ...defaults,
    agents: { ...defaults.agents, build: { ...defaults.agents.build, model: "claude:claude-opus-5-5" }, fix: { ...defaults.agents.fix, model: "claude:claude-opus-5-5" } },
  };
  const laneBrief = { criteria: criteriaOf(["it works"]), plan: "do it", tasks: [], deviations: [], properties: [], api: null, tests: null };
  const fix = { _tag: "Fix", brief: laneBrief, pr: 7, round: 1, opens: [], task: null, problem: { from: "review", findings: ["a.ts:1 — x — y"] } } as const;
  const info = { title: "Names", body: "", url: "https://github.com/o/r/issues/3", open: true };
  const pack: IntakePack = {
    issue: { number: 2, title: "Add unit tests", body: "for matching" },
    rules: [{ file: "AGENTS.md", text: "Swift only." }],
    paths: ["App/Models.swift", "README.md"],
    morePaths: 0,
    others: [{ number: 5, title: "Match names too", open: false }],
  };
  const review: ReviewPack = {
    issue: { number: 3, title: "Clean up OCR text", body: "body" },
    change: "PR #13",
    head: "a".repeat(40),
    criteria: criteriaOf(["E160B stays a letter"]),
    plan: "the plan",
    deviations: ["used a regex, not a parser: simpler"],
    decisions: [{ id: "q1", ask: "Keep the old format?", answer: "No, drop it." }],
    checks: ["build"],
    files: [{ path: "a.swift", added: 3, removed: 1, kind: "code" }],
    diff: "+let x = 1\n",
    rules: [{ file: "AGENTS.md", text: "Swift only." }],
    rubrics: [rubricFor("code", () => null)],
    noise: [],
  };
  const property = {
    id: "p1",
    when: "when x",
    result: "y",
    why: "z",
    behavior: "new" as const,
    code: [],
  };

  const cases: ReadonlyArray<readonly [string, BriefName, () => string]> = [
    ["triagePrompt", "triage", () => triagePrompt(pack)],
    ["planPrompt", "plan", () => planPrompt(pack, criteriaOf(["tests pass"]), null)],
    ["examPrompt", "exam", () => examPrompt({ issue: "#2", changes: [{ path: "AGENTS.md", change: "add a rule", why: "needed" }], redo: null })],
    [
      "writerPrompt",
      "test-writer",
      () =>
        writerPrompt({
          issue: "#2",
          plan: "the plan",
          base: "b".repeat(40),
          on: "default",
          properties: [property],
          decisions: [],
          api: null,
          box: { includes: ["**/*.test.ts"], taken: [] },
          testCommand: ["vitest", "run"],
          redo: null,
        }),
    ],
    [
      "mutantsPrompt",
      "test-writer-mutants",
      () =>
        mutantsPrompt({
          issue: "#2",
          head: "c".repeat(40),
          survived: [{ mutant: "src/a.ts:1:2:abcdef", mutator: "EqualityOperator", original: "a === b", replacement: "a !== b" }],
          includes: ["**/*.test.ts"],
          taken: [],
          note: null,
        }),
    ],
    ["briefOf Build", "build", () => briefOf({ _tag: "Build", brief: laneBrief, task: 0 }, repo, 3, info, same, [])],
    ["briefOf Fix", "build", () => briefOf(fix, repo, 3, info, same, [])],
    ["followUpOf", "build", () => followUpOf(fix, repo, 3, same, []).followUp?.message ?? ""],
    ["reviewPrompt", "review", () => reviewPrompt(review)],
  ];

  it("puts every slot-free line of its brief in each prompt, word for word", () => {
    for (const [fn, name, make] of cases) {
      const brief = loadBrief(name);
      const keys = Object.keys(brief.slots);
      const text = make();
      const lines = brief.body
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l !== "" && !placeholders(l).some((p) => keys.includes(p)));
      expect(lines.length, fn).toBeGreaterThan(0);
      for (const line of lines) expect(text, `${fn} (${name}.md)`).toContain(line);
    }
  });
});
