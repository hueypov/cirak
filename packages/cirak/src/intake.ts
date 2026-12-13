/**
 * Triage and plan, run lean: code reads the issue, the repo's rules and its file list at the default branch's tip,
 * and one read-only session answers a form. Neither step changes anything.
 */
import { spawnSync } from "node:child_process";
import { Schema } from "effect";
import type { IssueLine } from "./forge.ts";
import { type Event, MAX_TASKS, type Task } from "./lane.ts";
import { fetchBase } from "./local.ts";
import { fenced, RULE_FILES } from "./review.ts";

export type IntakePack = {
  readonly issue: { readonly number: number; readonly title: string; readonly body: string };
  readonly rules: ReadonlyArray<{ readonly file: string; readonly text: string }>;
  /** Every tracked path at the default branch's tip, up to `MAX_PATHS`. */
  readonly paths: ReadonlyArray<string>;
  readonly morePaths: number;
  /** The repo's other issues, newest first, open and closed: for triage to spot a duplicate. */
  readonly others: ReadonlyArray<IssueLine>;
};

/** How many other issues triage is shown. */
export const MAX_OTHERS = 200;

export const MAX_PATHS = 1500;

const git = (root: string, ...args: ReadonlyArray<string>) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

/** Reads the pack from the project's git at the default branch's tip. Throws if git cannot. */
export const packIntake = (root: string, issue: IntakePack["issue"], others: ReadonlyArray<IssueLine>): IntakePack => {
  const base = fetchBase(root);
  const listed = git(root, "ls-tree", "-r", "--name-only", base);
  if (listed.status !== 0) throw new Error(`git ls-tree failed: ${listed.stderr.trim()}`);
  const all = listed.stdout.split("\n").filter(Boolean);
  const rules = RULE_FILES.flatMap((file) => {
    const shown = git(root, "show", `${base}:${file}`);
    return shown.status === 0 && shown.stdout.trim() ? [{ file, text: shown.stdout }] : [];
  });
  return {
    issue,
    rules,
    paths: all.slice(0, MAX_PATHS),
    morePaths: Math.max(0, all.length - MAX_PATHS),
    others: others.filter((o) => o.number !== issue.number).slice(0, MAX_OTHERS),
  };
};

const context = (pack: IntakePack) =>
  [
    `## Issue #${pack.issue.number}: ${pack.issue.title}\n\n${fenced(pack.issue.body || "(no body)")}`,
    pack.rules.length ? `## The repo's rules\n\n${pack.rules.map((r) => `### ${r.file}\n\n${fenced(r.text)}`).join("\n\n")}` : "",
    `## Files in the repo\n\n${fenced(pack.paths.join("\n"))}${pack.morePaths ? `\n(and ${pack.morePaths} more)` : ""}`,
  ]
    .filter(Boolean)
    .join("\n\n");

const READ_ONLY = `Your working folder holds the repo at its default branch. You can read any file (Read, Grep, Glob); you cannot change anything.`;

/** What code does around the change, so no done-when line or plan step asks an agent to do it. */
const CODE_DOES = `Code does the rest of the work around the change: it makes the branch, pushes, opens the PR, runs the repo's checks and keeps their output. Never write a done-when line or a plan step about branches, pushing, the PR, or pasting check output; old local branches are not yours to reuse.`;

/** What the triager is sent. Pure. */
export const triagePrompt = (pack: IntakePack): string =>
  [
    `You triage one issue. ${READ_ONLY} Read just enough code to judge it.`,
    `Decide if it is real, clear, and one pull request's worth of work. If one of the other issues below is the same change or the same problem, open or closed, it is a duplicate: not actionable, with duplicateOf set to its number. If yes, write 1–6 "done when" lines a reviewer can check against a diff. ${CODE_DOES} If it is a duplicate, already done, or not something to build, say why in one line.`,
    context(pack),
    `## The repo's other issues\n\n${pack.others.length ? fenced(pack.others.map((o) => `#${o.number} (${o.open ? "open" : "closed"}) ${o.title}`).join("\n")) : "(none)"}`,
    `Answer with the form: actionable, then doneWhen (empty when not actionable), reason (null when actionable) and duplicateOf (an issue number, or null).`,
  ].join("\n\n");

/** What the planner is sent. Pure. */
export const planPrompt = (pack: IntakePack, doneWhen: ReadonlyArray<string>, note: string | null): string =>
  [
    `You plan one pull request. ${READ_ONLY} Read the code the change touches, and the decisions and glossary the rules point at, before you plan.`,
    `Write a plan of at most 40 lines of Markdown: the files to change and how, the tests to add or change, and the risks. Keep to what "done when" needs; nothing more. ${CODE_DOES}`,
    `With the plan, fill in: files (every file you will change or add, with new: true for a file that does not exist yet), covers (for each done-when line by its number, what in the plan does it), and tests (what each new or changed test proves). If the change needs no test, leave tests empty and say why in noTestsWhy. Code checks these against the repo.`,
    `Then tasks. Most plans are one task: its title, every done-when line, every file. Split into 2–${MAX_TASKS} tasks only when the plan has parts a builder can build and test one at a time, each a real step on its own (for example, a model change, then the screen that uses it). Each task gets a fresh builder that starts from the last task's commits, so order them so each builds on the one before. Every done-when line and every file belongs to some task.`,
    `## Done when\n\n${doneWhen.map((d, i) => `${i + 1}. ${d}`).join("\n")}`,
    note ? `## The owner asked for changes to the last plan\n\n${fenced(note)}` : "",
    context(pack),
    `Answer with the form: the plan as Markdown, then files, covers, tests, noTestsWhy and tasks.`,
  ]
    .filter(Boolean)
    .join("\n\n");

export const triageForm = {
  type: "object",
  properties: {
    actionable: { type: "boolean" },
    doneWhen: { type: "array", items: { type: "string" } },
    reason: { type: ["string", "null"] },
    duplicateOf: { type: ["integer", "null"] },
  },
  required: ["actionable", "doneWhen", "reason", "duplicateOf"],
  additionalProperties: false,
} as const;

export const planForm = {
  type: "object",
  properties: {
    plan: { type: "string" },
    files: {
      type: "array",
      items: {
        type: "object",
        properties: { path: { type: "string" }, new: { type: "boolean" } },
        required: ["path", "new"],
        additionalProperties: false,
      },
    },
    covers: {
      type: "array",
      items: {
        type: "object",
        properties: { line: { type: "integer" }, by: { type: "string" } },
        required: ["line", "by"],
        additionalProperties: false,
      },
    },
    tests: { type: "array", items: { type: "string" } },
    noTestsWhy: { type: ["string", "null"] },
    tasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          lines: { type: "array", items: { type: "integer" } },
          files: { type: "array", items: { type: "string" } },
        },
        required: ["title", "lines", "files"],
        additionalProperties: false,
      },
    },
  },
  required: ["plan", "files", "covers", "tests", "noTestsWhy", "tasks"],
  additionalProperties: false,
} as const;

const Triage = Schema.Struct({
  actionable: Schema.Boolean,
  doneWhen: Schema.Array(Schema.String),
  reason: Schema.NullOr(Schema.String),
  duplicateOf: Schema.NullOr(Schema.Int),
});
const Plan = Schema.Struct({
  plan: Schema.String,
  files: Schema.Array(Schema.Struct({ path: Schema.String, new: Schema.Boolean })),
  covers: Schema.Array(Schema.Struct({ line: Schema.Int, by: Schema.String })),
  tests: Schema.Array(Schema.String),
  noTestsWhy: Schema.NullOr(Schema.String),
  tasks: Schema.Array(Schema.Struct({ title: Schema.String, lines: Schema.Array(Schema.Int), files: Schema.Array(Schema.String) })),
});
export type PlanForm = typeof Plan.Type;
const decodeTriage = Schema.decodeUnknownSync(Triage);
const decodePlan = Schema.decodeUnknownSync(Plan);

type Answer = { readonly event: Event } | { readonly refused: string };

const doesNotFit = (e: unknown): Answer => ({ refused: `the form does not fit: ${e instanceof Error ? e.message : String(e)}` });

/** The lane's event for a triage form, or why it is refused. Pure. */
export const eventOfTriage = (form: unknown, others: ReadonlyArray<IssueLine>): Answer => {
  let read: typeof Triage.Type;
  try {
    read = decodeTriage(form);
  } catch (e) {
    return doesNotFit(e);
  }
  const lines = read.doneWhen.map((d) => d.trim()).filter(Boolean);
  if (read.duplicateOf !== null) {
    if (read.actionable) return { refused: "a duplicate is not actionable: set actionable to false, or duplicateOf to null" };
    const same = others.find((o) => o.number === read.duplicateOf);
    if (!same) return { refused: `#${read.duplicateOf} is not one of the other issues listed` };
    const why = read.reason?.trim();
    return { event: { _tag: "NotActionable", reason: `duplicate of #${same.number} (${same.title})${why ? `: ${why}` : ""}` } };
  }
  if (read.actionable) {
    if (lines.length === 0) return { refused: "an actionable issue needs at least one done-when line" };
    if (lines.length > 6) return { refused: `give at most 6 done-when lines, not ${lines.length}` };
    return { event: { _tag: "Triaged", doneWhen: [lines[0]!, ...lines.slice(1)] } };
  }
  const reason = read.reason?.trim();
  return reason ? { event: { _tag: "NotActionable", reason } } : { refused: "say in one line why it is not actionable" };
};

const pathOf = (path: string) => path.trim().replace(/^\.\//, "");

/** Longest plan code takes; the prompt asks for 40 lines and this leaves room. */
export const MAX_PLAN_LINES = 60;

/**
 * Every problem code finds in a plan form, one sentence each, for the planner to fix in the same session. Empty: it
 * passes. Pure: `exists` says whether a path is on the default branch. It reads the form, not its meaning: whether
 * a "covers" entry really does what its line asks is the owner's call.
 */
export const checkPlan = (form: PlanForm, doneWhen: ReadonlyArray<string>, exists: (path: string) => boolean): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  const plan = form.plan.trim();
  if (!plan) problems.push("The plan is empty.");
  const lines = plan.split("\n").length;
  if (lines > MAX_PLAN_LINES) problems.push(`Keep the plan to 40 lines; this one has ${lines}.`);

  const covered = new Set<number>();
  for (const c of form.covers) {
    if (c.line < 1 || c.line > doneWhen.length) problems.push(`covers names done-when line ${c.line}, but there are only ${doneWhen.length}.`);
    else if (!c.by.trim()) problems.push(`covers for done-when line ${c.line} does not say what does it.`);
    else covered.add(c.line);
  }
  doneWhen.forEach((d, i) => {
    if (!covered.has(i + 1)) problems.push(`Nothing in covers does done-when line ${i + 1} ("${d}").`);
  });

  const paths = form.files.map((f) => ({ path: pathOf(f.path), new: f.new }));
  if (paths.length === 0) problems.push("files is empty: name every file you will change or add.");
  for (const f of paths) {
    if (!f.path) problems.push("files has an empty path.");
    else if (f.new && exists(f.path)) problems.push(`${f.path} is marked new, but it is already on the default branch.`);
    else if (!f.new && !exists(f.path)) problems.push(`${f.path} is not on the default branch. Check the path, or mark it new.`);
  }

  if (form.tests.every((t) => !t.trim()) && !form.noTestsWhy?.trim())
    problems.push("tests is empty: name what each test proves, or say in noTestsWhy why the change needs none.");

  if (form.tasks.length === 0) problems.push("tasks is empty: give one task for the whole plan, or split it.");
  if (form.tasks.length > MAX_TASKS) problems.push(`Split into at most ${MAX_TASKS} tasks, not ${form.tasks.length}.`);
  const planned = new Set(paths.map((f) => f.path));
  form.tasks.forEach((task, i) => {
    const name = `Task ${i + 1}`;
    if (!task.title.trim()) problems.push(`${name} has no title.`);
    if (task.lines.length === 0 && task.files.length === 0) problems.push(`${name} has no done-when lines and no files.`);
    for (const line of task.lines)
      if (line < 1 || line > doneWhen.length) problems.push(`${name} names done-when line ${line}, but there are only ${doneWhen.length}.`);
    for (const file of task.files) if (!planned.has(pathOf(file))) problems.push(`${name} names ${file}, which is not in files.`);
  });
  if (form.tasks.length > 0) {
    doneWhen.forEach((_, i) => {
      if (!form.tasks.some((task) => task.lines.includes(i + 1))) problems.push(`No task does done-when line ${i + 1}.`);
    });
    for (const path of planned) if (!form.tasks.some((task) => task.files.some((f) => pathOf(f) === path))) problems.push(`No task changes ${path}.`);
  }
  return problems;
};

/** The plan as the owner, the builder and the reviewer read it: the Markdown, then which part does each done-when line. Pure. */
export const planTextOf = (form: PlanForm, doneWhen: ReadonlyArray<string>): string => {
  const covers = doneWhen.map((d, i) => {
    const by = form.covers.filter((c) => c.line === i + 1).map((c) => c.by.trim());
    return `${i + 1}. ${d} — ${by.join("; ")}`;
  });
  const tasks = form.tasks.length > 1 ? `\n\n**Tasks**, each built by a fresh builder, in order\n\n${tasksOf(form).map((t, i) => `${i + 1}. ${t.title} (done-when ${t.lines.join(", ") || "none"})`).join("\n")}` : "";
  return `${form.plan.trim()}\n\n**Covers**\n\n${covers.join("\n")}${tasks}`;
};

/** The form's tasks as the lane keeps them: trimmed, paths cleaned. Pure. */
const tasksOf = (form: PlanForm): ReadonlyArray<Task> =>
  form.tasks.map((t) => ({ title: t.title.trim(), lines: t.lines, files: t.files.map(pathOf) }));

/** The lane's event for a plan form, or every reason it is refused. Pure. */
export const eventOfPlan = (form: unknown, doneWhen: ReadonlyArray<string>, exists: (path: string) => boolean): Answer => {
  let read: PlanForm;
  try {
    read = decodePlan(form);
  } catch (e) {
    return doesNotFit(e);
  }
  const problems = checkPlan(read, doneWhen, exists);
  return problems.length
    ? { refused: `fix each of these:\n${problems.map((p) => `- ${p}`).join("\n")}\n` }
    : { event: { _tag: "Planned", plan: planTextOf(read, doneWhen), ...(read.tasks.length > 1 ? { tasks: tasksOf(read) } : {}) } };
};
