import { describe, expect, it } from "vitest";
import { briefOf, followUpOf } from "./briefs.ts";
import { type Config, defaults } from "./config.ts";
import { apply, type Event, type Lane, type Rules, start } from "./lane.ts";

// What the agents of a split plan are told about their own task and the later ones (issue #191). Each lane here is
// reached through its real events. The plan's own text is neutral, so a name or a line in a brief is there because the
// brief gives it to the agent. The words of a brief are free: a test only asks that one sentence says the thing.

const repo = { owner: "acme", name: "web" };
const ISSUE = 3;
const SHA = "a".repeat(40);
const info = { title: "Notes", body: "Notes are wanted.", url: "https://github.com/acme/web/issues/3", open: true };
const MODEL = "claude:claude-opus-5-5";
/** Build and fix use one model, so a fix may go into the build's own chat. */
const config: Config = {
  ...defaults,
  agents: { ...defaults.agents, build: { ...defaults.agents.build, model: MODEL }, fix: { ...defaults.agents.fix, model: MODEL } },
};
const RULES: Rules = { rounds: 3, askBeforeShip: false, testsFirst: true, mutation: false };

const PARTS = [
  { key: "alpha", title: "Post the notes", api: "export declare const postOnceNow: () => void;" },
  { key: "beta", title: "Pin the notes", api: "export declare const pinToTop: () => void;" },
  { key: "gamma", title: "Colour the notes", api: "export declare const paintInRed: () => void;" },
] as const;
type Part = (typeof PARTS)[number];

const propertyOf = (p: Part) => `${p.key}-property is used`;
const lineOf = (p: Part) => `${p.key}-line is met`;
const testFileOf = (p: Part) => `src/${p.key}.test.ts`;

/**
 * `own names`: each task has its own. `one list`: a plan from before, with one list for all tasks. `no numbers`: one from
 * before its Properties named a task too, so no test is held back.
 */
type Kind = "own names" | "one list" | "no numbers";

/** From the done-when lines to the first task's build. */
const toBuild = (n: number, kind: Kind = "own names"): ReadonlyArray<unknown> => {
  const parts = PARTS.slice(0, n);
  const held = parts.slice(1).map((p, i) => ({ task: i + 2, files: [testFileOf(p)] }));
  return [
    { _tag: "Triaged", doneWhen: parts.map(lineOf) },
    {
      _tag: "Planned",
      plan: "Do the work.",
      api: parts.map((p) => p.api).join("\n"),
      properties: parts.map((p, i) => ({
        id: `p${i + 1}`,
        when: propertyOf(p),
        result: "it works",
        why: "else it is lost",
        behavior: "new",
        code: [],
        ...(kind === "no numbers" ? {} : { task: i + 1 }),
      })),
      tasks: parts.map((p, i) => ({ title: p.title, criteria: [`c${i + 1}`], files: [`src/${p.key}.ts`], ...(kind === "own names" ? { api: p.api } : {}) })),
    },
    { _tag: "PlanApproved" },
    { _tag: "TestsWritten", sha: SHA, files: parts.map(testFileOf), checked: [], ...(kind === "no numbers" ? {} : { held: { from: SHA, tasks: held } }) },
  ];
};

const BUILT = { _tag: "TaskBuilt" };
const LAST_BUILT = { _tag: "Built" };
const FIXED = { _tag: "Fixed" };
const CHECKS_PASSED = { _tag: "ChecksPassed", sha: SHA };
const CHECKS_FAILED = { _tag: "ChecksFailed", sha: SHA, output: "it broke" };
const REVIEW_PASSED = { _tag: "ReviewPassed", sha: SHA };
const given = (p: Part) => ({ _tag: "TestsGiven", sha: SHA, files: [testFileOf(p)] });
/** A failed review, and the test written for its finding: a fix round is next. */
const REVIEW_FAILED = [
  { _tag: "ReviewFailed", sha: SHA, findings: ["[bug] an empty note is taken"] },
  { _tag: "TestsWritten", sha: SHA, files: ["src/found.test.ts"], checked: [] },
];
/** From the first task's build to the second's. */
const toSecond = (kind: Kind = "own names") => [BUILT, CHECKS_PASSED, REVIEW_PASSED, ...(kind === "no numbers" ? [] : [given(PARTS[1])])];

const laneAt = (events: ReadonlyArray<unknown>, rules: Rules = RULES): Lane => (events as ReadonlyArray<Event>).reduce((lane, e) => apply(lane, e, rules), start);

const agentAt = (events: ReadonlyArray<unknown>, step: "Build" | "Fix", task: number | null, rules?: Rules) => {
  const lane = laneAt(events, rules);
  expect(lane).toMatchObject({ _tag: step, task });
  if (lane._tag !== "Build" && lane._tag !== "Fix") throw new Error(`the lane is at ${lane._tag}`);
  return lane;
};
type At = ReturnType<typeof agentAt>;

const brief = (lane: At): string => briefOf(lane, repo, ISSUE, info, config, []);
const followUp = (lane: At): string => followUpOf(lane, repo, ISSUE, config, [], info).followUp?.message ?? "";

const sentencesOf = (text: string) => text.split(/(?<=[.!?])\s+|\n+/).filter(Boolean);
/** One sentence, or two in a row, say that later tasks come later and are not built now. */
const saysLater = (text: string): boolean => {
  const all = sentencesOf(text);
  return all.some((s, i) => {
    const both = `${s} ${all[i + 1] ?? ""}`;
    return /\blater\b/i.test(s) && /\btasks?\b/i.test(s) && /\b(not|never|don't|leave|no)\b/i.test(both) && /\bbuil[dt]/i.test(both);
  });
};
const saysAllBuilt = (text: string) => sentencesOf(text).some((s) => /\b(all|every|each)\b/i.test(s) && /\btasks?\b/i.test(s) && /\bbuilt\b/i.test(s));
const saysWholePlans = (text: string) => sentencesOf(text).some((s) => /\b(whole|entire|full)\b.*\bplan/i.test(s) || /\b(all|every)\b.*\btasks?\b/i.test(s));
const saysOnlyNeeded = (text: string) => sentencesOf(text).some((s) => /\bonly\b/i.test(s) && /\b(names?|ones|those)\b/i.test(s) && /\btask\b/i.test(s) && /\bneed/i.test(s));

/** The fix rounds the first of two tasks can have, by what asks for them. */
const FIRST_FIXES = {
  checks: [BUILT, CHECKS_FAILED],
  review: [BUILT, CHECKS_PASSED, ...REVIEW_FAILED],
  main: [BUILT, { _tag: "MainConflicts", files: ["src/other.ts"] }],
};

describe("the briefs of a split plan", () => {
  it("p1: the first task's build brief gives its own names and none of the second task's", () => {
    const text = brief(agentAt(toBuild(2), "Build", 0));
    expect(text).toContain(PARTS[0].api);
    expect(text).not.toContain("pinToTop");
  });

  it("p2: a fix brief on the first task names it by number and title, and says later tasks are not to be built now", () => {
    for (const [from, events] of Object.entries(FIRST_FIXES)) {
      const text = brief(agentAt([...toBuild(2), ...events], "Fix", 0));
      expect(text, from).toMatch(/\btask (number |#)?1\b/i);
      expect(text, from).toContain(PARTS[0].title);
      expect(saysLater(text), from).toBe(true);
    }
  });

  it("p3: a fix brief on the first task gives its own names and none of the second task's", () => {
    for (const [from, events] of Object.entries(FIRST_FIXES)) {
      const text = brief(agentAt([...toBuild(2), ...events], "Fix", 0));
      expect(text, from).toContain(PARTS[0].api);
      expect(text, from).not.toContain("pinToTop");
    }
  });

  it("p4: a build or fix brief of one task holds that task's Properties and done-when lines and no other task's", () => {
    const first = toBuild(3);
    const second = [...first, ...toSecond()];
    const lanes = [
      { mine: 0, lane: agentAt(first, "Build", 0) },
      { mine: 0, lane: agentAt([...first, BUILT, CHECKS_FAILED], "Fix", 0) },
      { mine: 1, lane: agentAt(second, "Build", 1) },
      { mine: 1, lane: agentAt([...second, BUILT, CHECKS_FAILED], "Fix", 1) },
    ];
    for (const { mine, lane } of lanes) {
      const text = brief(lane);
      const at = `${lane._tag} of task ${mine + 1}`;
      expect(PARTS.filter((p) => text.includes(propertyOf(p))).map((p) => p.key), at).toEqual([PARTS[mine]!.key]);
      expect(PARTS.filter((p) => text.includes(lineOf(p))).map((p) => p.key), at).toEqual([PARTS[mine]!.key]);
    }
  });

  it("p5: a fix sent into the build's own chat names the task, gives only its names and Properties, and says later tasks come later", () => {
    for (const [from, events] of Object.entries(FIRST_FIXES)) {
      const text = followUp(agentAt([...toBuild(2), ...events], "Fix", 0));
      expect(text, from).toMatch(/\btask (number |#)?1\b/i);
      expect(text, from).toContain(PARTS[0].title);
      expect(text, from).toContain(PARTS[0].api);
      expect(text, from).not.toContain("pinToTop");
      expect(text, from).toContain(propertyOf(PARTS[0]));
      expect(text, from).not.toContain(propertyOf(PARTS[1]));
      expect(saysLater(text), from).toBe(true);
    }
  });

  it("p6: a fix from the review of the whole change says all tasks are built, and gives the names and Properties of every task still in the plan", () => {
    /** The last task is built and passes its own review; the review of the whole change fails. */
    const wholeFails = [LAST_BUILT, CHECKS_PASSED, REVIEW_PASSED, ...REVIEW_FAILED];
    const two = brief(agentAt([...toBuild(2), ...toSecond(), ...wholeFails], "Fix", null));
    expect(saysAllBuilt(two)).toBe(true);
    for (const p of PARTS.slice(0, 2)) {
      expect(two).toContain(p.api);
      expect(two).toContain(propertyOf(p));
    }

    // Three tasks. The one fix round is spent on the first, and the owner cuts the second.
    const cut = [BUILT, CHECKS_FAILED, FIXED, CHECKS_FAILED, { _tag: "ScopeCut", note: "Leave it out.", drop: ["c2"] }, FIXED, CHECKS_PASSED, REVIEW_PASSED, given(PARTS[2])];
    const left = brief(agentAt([...toBuild(3), ...cut, ...wholeFails], "Fix", null, { ...RULES, rounds: 1 }));
    expect(saysAllBuilt(left)).toBe(true);
    for (const p of [PARTS[0], PARTS[2]]) {
      expect(left).toContain(p.api);
      expect(left).toContain(propertyOf(p));
    }
    expect(left).not.toContain("pinToTop");
    expect(left).not.toContain(propertyOf(PARTS[1]));
  });

  it("p7: on a lane with one list of names for all tasks, the brief shows it whole, says whose it is, and says to build only what this task needs", () => {
    for (const kind of ["one list", "no numbers"] as const) {
      const first = toBuild(2, kind);
      const fix = agentAt([...first, BUILT, CHECKS_FAILED], "Fix", 0);
      const texts = {
        "first build": brief(agentAt(first, "Build", 0)),
        "second build": brief(agentAt([...first, ...toSecond(kind)], "Build", 1)),
        "first fix": brief(fix),
        "first fix in the build's chat": followUp(fix),
      };
      for (const [which, text] of Object.entries(texts)) {
        const at = `${kind}, ${which}`;
        for (const p of PARTS.slice(0, 2)) expect(text, at).toContain(p.api);
        expect(saysWholePlans(text), at).toBe(true);
        expect(saysOnlyNeeded(text), at).toBe(true);
      }
    }
  });
});
