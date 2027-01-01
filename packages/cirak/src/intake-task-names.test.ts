import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { eventOfPlan, type PlanForm, planTextOf } from "./intake.ts";
import { apply, type Rules, start } from "./lane.ts";

// Each task of a split plan lists its own public names, and the plan's text shows the task of each Property (issue #191).

const RULES: Rules = { rounds: 3, askBeforeShip: false, testsFirst: true, mutation: false };
const LINES = ["a post is made once", "a post can be pinned", "a post can be coloured"] as const;
const FILES = ["src/posts.ts", "src/pins.ts", "src/colours.ts"] as const;
const repo = { exists: (path: string) => (FILES as ReadonlyArray<string>).includes(path), isRule: () => false };

const POST = "export declare const postOnce: () => void;";
const PAINT = "export declare const paint: () => void;";

/** A plan form of `n` parts, with one Property for each entry of `tasks`: the task it names. */
const formOf = (n: number, tasks: ReadonlyArray<number | null>) => {
  const criteria = criteriaOf([LINES[0], ...LINES.slice(1, n)]);
  const form: PlanForm = {
    size: { small: false, why: "It changes what people see." },
    plan: "Change the posts.",
    files: FILES.slice(0, n).map((path) => ({ path, new: false })),
    covers: criteria.map((c) => ({ criterion: c.id, by: "the change" })),
    properties: tasks.map((task, i) => ({
      when: `case ${i} happens`,
      result: `outcome ${i} is seen`,
      why: "else a post is lost",
      behavior: i % 2 === 0 ? "new" : "existing",
      code: [{ file: FILES[0], name: "post" }],
      tool: "test",
      task,
    })),
    noTestsWhy: null,
    api: null,
    exam: [],
    doneWhen: criteria.map(({ id, text }) => ({ id, text })),
    tasks: criteria.map((c, i) => ({ title: `part ${i + 1}`, criteria: [c.id], files: [FILES[i]!] })),
    questions: [],
    gaps: [],
    pointers: [],
    jobs: [],
  };
  return { criteria, form };
};

/** The form with `names` on its tasks, and `api` for the whole plan. */
const withNames = (form: PlanForm, names: ReadonlyArray<string | null>, api: string | null): unknown => ({
  ...form,
  api,
  tasks: form.tasks.map((t, i) => ({ ...t, api: names[i] ?? null })),
});

/** The line of each Property in the plan's text, in order. */
const propertyLines = (text: string, count: number) =>
  Array.from({ length: count }, (_, i) => {
    const lines = text.split("\n").filter((line) => new RegExp(`^- p${i + 1}\\b`).test(line));
    expect(lines, `the lines of p${i + 1}`).toHaveLength(1);
    return lines[0]!;
  });

describe("the names of a split plan", () => {
  it("p8: names on the tasks are taken, each task keeps its own, and the full list has all of them in task order", () => {
    const { criteria, form } = formOf(3, [1, 2, 3]);
    // The second task adds no name.
    const read = eventOfPlan(withNames(form, [POST, null, PAINT], null), criteria, false, repo);
    expect(read).toHaveProperty("event");
    if (!("event" in read)) return;
    const lane = apply(apply(start, { _tag: "Triaged", doneWhen: [...LINES] }, RULES), read.event, RULES);
    expect(lane._tag).toBe("AwaitPlanOk");
    if (lane._tag !== "AwaitPlanOk") return;
    expect(lane.tasks.map((t) => t.api ?? null)).toEqual([POST, null, PAINT]);
    const all = lane.api ?? "";
    expect(all).toContain(POST);
    expect(all).toContain(PAINT);
    expect(all.indexOf(POST)).toBeLessThan(all.indexOf(PAINT));
  });

  it("p9: a split plan with one list of names for the whole plan is refused, and told to give each name in its task", () => {
    const split = formOf(2, [1, 2]);
    const read = eventOfPlan(withNames(split.form, [null, null], `${POST}\n${PAINT}`), split.criteria, false, repo);
    const refused = "refused" in read ? read.refused : "";
    expect(refused.split("\n").some((line) => /\bnames?\b/i.test(line) && /\btasks?\b/i.test(line))).toBe(true);
    // The list is the only thing wrong with it, and a plan with one task may still have one.
    expect(eventOfPlan(withNames(split.form, [null, null], null), split.criteria, false, repo)).toHaveProperty("event");
    const one = formOf(1, [null]);
    expect(eventOfPlan(withNames(one.form, [null], POST), one.criteria, false, repo)).toHaveProperty("event");
  });
});

describe("the Properties in the plan's text", () => {
  it("p18: each Property's line of a split plan names the number of its task", () => {
    const tasks = [2, 1, 3, 2];
    const { criteria, form } = formOf(3, tasks);
    const named = propertyLines(planTextOf(form, criteria), tasks.length).map((line) => [...line.matchAll(/\btask (\d+)\b/gi)].map((m) => Number(m[1])));
    expect(named).toEqual(tasks.map((task) => [task]));
  });

  it("p19: each Property's line of a plan with one task has its id and kind, and no task number", () => {
    // The planner may number the only task all the same.
    for (const task of [null, 1]) {
      const { criteria, form } = formOf(1, [task, task]);
      const [first, second] = propertyLines(planTextOf(form, criteria), 2);
      expect(first).toMatch(/\bnew\b/);
      expect(second).toMatch(/\bexisting\b/);
      for (const line of [first, second]) expect(line).not.toMatch(/\btask\b/i);
    }
  });
});
