/**
 * Triage and plan, run lean: code reads the issue, the repo's rules and its file list at the default branch's tip,
 * and one read-only session answers a form. Neither step changes anything.
 */
import { spawnSync } from "node:child_process";
import { Schema } from "effect";
import type { IssueLine } from "./forge.ts";
import { type Criteria, type Criterion, listOf, markOf, revise } from "./criteria.ts";
import { barText, NO_IDS, type NoRule, opensOf } from "./bar.ts";
import { type Event, MAX_TASKS, type Task } from "./lane.ts";
import { fetchBase } from "./local.ts";
import { fenced, RULE_FILES } from "./review.ts";
import type { Property } from "./testwriter.ts";
import type { ExamChange } from "./exam.ts";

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

/** A question triage asked the owner, and the answer. */
export type Asked = { readonly question: string; readonly answer: string };

/** What the triager is sent. Pure. */
export const triagePrompt = (pack: IntakePack, answers: ReadonlyArray<Asked> = []): string =>
  [
    `You triage one issue. ${READ_ONLY} Read just enough code to judge it.`,
    `Answer one of four:`,
    `- "yes": something gets built or changed (code, docs, config, a workflow), one pull request's worth. Write 1–6 "done when" lines a reviewer can check against a diff. ${CODE_DOES}`,
    `- "duplicate": the same change, or the same problem, as one of the other issues below, open or closed. Set duplicateOf to its number.`,
    `- "no": it is not to be built, for exactly one of the rules below. Name the rule and say why in one line.`,
    `- "ask": the owner must choose before anything is built: between options, on a direction, a name, a policy, a trade-off. A builder must not pick for them. Say what is asked in question (one or two sentences) and give at least two options. Do not ask what the code can answer: read it.`,
    `An open question the plan can carry with a lean is "yes", not "ask": the owner sees the plan and its leans before anything is built.`,
    `## The rules for "no"\n\n${barText()}`,
    answers.length ? `## The owner already answered\n\n${answers.map((a) => `Q: ${a.question}\nA: ${a.answer}`).join("\n\n")}` : "",
    context(pack),
    `## The repo's other issues\n\n${pack.others.length ? fenced(pack.others.map((o) => `#${o.number} (${o.open ? "open" : "closed"}) ${o.title}`).join("\n")) : "(none)"}`,
    `Answer with the form: answer, then doneWhen (for "yes", else empty), rule and reason (for "no", else null), duplicateOf (for "duplicate", else null), question (for "ask", else null) and options (for "ask", else empty).`,
  ]
    .filter(Boolean)
    .join("\n\n");

/** What the planner is sent. Pure. */
export const planPrompt = (pack: IntakePack, criteria: Criteria, note: string | null): string =>
  [
    `You plan one pull request. ${READ_ONLY} Read the code the change touches, and the decisions and glossary the rules point at, before you plan.`,
    `Write a plan of at most 40 lines of Markdown: the files to change and how, the tests to add or change, and the risks. Keep to what "done when" needs; nothing more. ${CODE_DOES}`,
    `If a choice is open that the owner should make, do not pick it silently: end the plan with "## Open questions", each with the options and the one you lean to and why. The plan is built on your leans unless the owner says otherwise when they approve it.`,
    `With the plan, fill in: files (every file you will change or add, with new: true for a file that does not exist yet), covers (for each done-when line by its id, like c1, what in the plan does it), and properties. Code checks these against the repo.`,
    `Properties are the claims tests check, and they last as tests: a test writer writes one test for each before anything is built. Each says when (the situation), result (what then holds), why (what goes wrong if it breaks), behavior ("new": not true on the default branch yet, so its test must fail there; "existing": true already, so its test must pass there and keep passing), and code (the file and top-level name it checks; empty for a new name that does not exist yet). Write a property for each thing the change must do that a test can see, and an existing one for behavior the change must not break. If the change needs no test, leave properties empty and say why in noTestsWhy.`,
    `If the change needs a rule changed (${"`"}AGENTS.md${"`"}, ${"`"}CLAUDE.md${"`"}, ${"`"}.cirak.toml${"`"}, ${"`"}.cirak/${"`"}, ${"`"}.kalfa/${"`"}, CI workflows, CODEOWNERS, Stryker's settings, or a path the repo adds), list it in exam: its path, the change, and why. Rule changes land first, in a pull request of their own the owner says yes to, before any test or code; never put a rule file in files or a task. Else exam is empty.`,
    `If a new property's test needs names the build will add, write them in api: one TypeScript block with each new exported name and its type, so the tests and the build agree. Else null.`,
    `Then doneWhen: the done-when list, each line with its id and words, exactly as given. Change it only if the owner's note below asks: reword a line (keep its id), add one (id null), or leave one out.`,
    `Then tasks. Most plans are one task: its title, every done-when id, every file. Split into 2–${MAX_TASKS} tasks only when the plan has parts a builder can build and test one at a time, each a real step on its own (for example, a model change, then the screen that uses it). Each task gets a fresh builder that starts from the last task's commits, so order them so each builds on the one before. Every done-when id and every file belongs to some task.`,
    `## Done when\n\n${listOf(criteria)}`,
    note ? `## The owner asked for changes to the last plan\n\n${fenced(note)}` : "",
    context(pack),
    `Answer with the form: the plan as Markdown, then files, covers, properties, noTestsWhy, api, exam, doneWhen and tasks.`,
  ]
    .filter(Boolean)
    .join("\n\n");

export const triageForm = {
  type: "object",
  properties: {
    answer: { type: "string", enum: ["yes", "no", "duplicate", "ask"] },
    doneWhen: { type: "array", items: { type: "string" } },
    rule: { type: ["string", "null"], enum: [...NO_IDS, null] },
    reason: { type: ["string", "null"] },
    duplicateOf: { type: ["integer", "null"] },
    question: { type: ["string", "null"] },
    options: { type: "array", items: { type: "string" } },
  },
  required: ["answer", "doneWhen", "rule", "reason", "duplicateOf", "question", "options"],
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
        properties: { criterion: { type: "string" }, by: { type: "string" } },
        required: ["criterion", "by"],
        additionalProperties: false,
      },
    },
    properties: {
      type: "array",
      items: {
        type: "object",
        properties: {
          when: { type: "string" },
          result: { type: "string" },
          why: { type: "string" },
          behavior: { type: "string", enum: ["new", "existing"] },
          code: {
            type: "array",
            items: { type: "object", properties: { file: { type: "string" }, name: { type: "string" } }, required: ["file", "name"], additionalProperties: false },
          },
        },
        required: ["when", "result", "why", "behavior", "code"],
        additionalProperties: false,
      },
    },
    noTestsWhy: { type: ["string", "null"] },
    api: { type: ["string", "null"] },
    exam: {
      type: "array",
      items: {
        type: "object",
        properties: { path: { type: "string" }, change: { type: "string" }, why: { type: "string" } },
        required: ["path", "change", "why"],
        additionalProperties: false,
      },
    },
    doneWhen: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: ["string", "null"] }, text: { type: "string" } },
        required: ["id", "text"],
        additionalProperties: false,
      },
    },
    tasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          criteria: { type: "array", items: { type: "string" } },
          files: { type: "array", items: { type: "string" } },
        },
        required: ["title", "criteria", "files"],
        additionalProperties: false,
      },
    },
  },
  required: ["plan", "files", "covers", "properties", "noTestsWhy", "api", "exam", "doneWhen", "tasks"],
  additionalProperties: false,
} as const;

const Triage = Schema.Struct({
  answer: Schema.Literals(["yes", "no", "duplicate", "ask"]),
  doneWhen: Schema.Array(Schema.String),
  rule: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
  duplicateOf: Schema.NullOr(Schema.Int),
  question: Schema.NullOr(Schema.String),
  options: Schema.Array(Schema.String),
});
const Plan = Schema.Struct({
  plan: Schema.String,
  files: Schema.Array(Schema.Struct({ path: Schema.String, new: Schema.Boolean })),
  covers: Schema.Array(Schema.Struct({ criterion: Schema.String, by: Schema.String })),
  properties: Schema.Array(
    Schema.Struct({
      when: Schema.String,
      result: Schema.String,
      why: Schema.String,
      behavior: Schema.Literals(["new", "existing"]),
      code: Schema.Array(Schema.Struct({ file: Schema.String, name: Schema.String })),
    }),
  ),
  noTestsWhy: Schema.NullOr(Schema.String),
  api: Schema.NullOr(Schema.String),
  exam: Schema.Array(Schema.Struct({ path: Schema.String, change: Schema.String, why: Schema.String })),
  doneWhen: Schema.Array(Schema.Struct({ id: Schema.NullOr(Schema.String), text: Schema.String })),
  tasks: Schema.Array(Schema.Struct({ title: Schema.String, criteria: Schema.Array(Schema.String), files: Schema.Array(Schema.String) })),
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
  switch (read.answer) {
    case "yes": {
      const lines = read.doneWhen.map((d) => d.trim()).filter(Boolean);
      if (lines.length === 0) return { refused: 'a "yes" needs at least one done-when line' };
      if (lines.length > 6) return { refused: `give at most 6 done-when lines, not ${lines.length}` };
      return { event: { _tag: "Triaged", doneWhen: [lines[0]!, ...lines.slice(1)] } };
    }
    case "ask": {
      const question = read.question?.trim();
      if (!question) return { refused: 'an "ask" says what is asked in question' };
      const options = read.options.map((o) => o.trim()).filter(Boolean);
      if (options.length < 2) return { refused: 'an "ask" gives at least two options. If the plan can carry the question with a lean, answer "yes"' };
      return { event: { _tag: "Asked", question, options } };
    }
    case "duplicate": {
      const same = others.find((o) => o.number === read.duplicateOf);
      if (!same) return { refused: read.duplicateOf === null ? "a duplicate needs duplicateOf" : `#${read.duplicateOf} is not one of the other issues listed` };
      const why = read.reason?.trim();
      return { event: { _tag: "NotActionable", rule: "duplicate", reason: `duplicate of #${same.number} (${same.title})${why ? `: ${why}` : ""}` } };
    }
    case "no": {
      if (read.rule === null || !NO_IDS.includes(read.rule))
        return { refused: `a "no" names one rule: ${NO_IDS.join(", ")}. If none fits, answer "ask"` };
      const rule = read.rule as NoRule;
      const why = read.reason?.trim();
      if (!why) return { refused: 'say in one line why it is a "no"' };
      return { event: { _tag: "NotActionable", rule, reason: `${opensOf(rule)}. ${why}` } };
    }
  }
};

const pathOf = (path: string) => path.trim().replace(/^\.\//, "");

/** Longest plan code takes; the prompt asks for 40 lines and this leaves room. */
export const MAX_PLAN_LINES = 60;

/**
 * Every problem code finds in a plan form, one sentence each, for the planner to fix in the same session. Empty: it
 * passes. Pure: `criteria` is the done-when list as revised; `repo` says whether a path is on the default branch, and
 * whether it is a rule file (exam.ts).
 * It reads the form, not its meaning: whether a "covers" entry really does what its line asks is the owner's call.
 */
export type RepoView = { readonly exists: (path: string) => boolean; readonly isRule: (path: string) => boolean };

export const checkPlan = (form: PlanForm, criteria: Criteria, repo: RepoView): ReadonlyArray<string> => {
  const { exists, isRule } = repo;
  const problems: Array<string> = [];
  const plan = form.plan.trim();
  if (!plan) problems.push("The plan is empty.");
  const lines = plan.split("\n").length;
  if (lines > MAX_PLAN_LINES) problems.push(`Keep the plan to 40 lines; this one has ${lines}.`);
  const ids = new Set(criteria.map((c) => c.id));

  const covered = new Set<string>();
  for (const c of form.covers) {
    if (!ids.has(c.criterion)) problems.push(`covers names ${c.criterion}, which is not a done-when id (${[...ids].join(", ")}).`);
    else if (!c.by.trim()) problems.push(`covers for ${c.criterion} does not say what does it.`);
    else covered.add(c.criterion);
  }
  for (const c of criteria) if (!covered.has(c.id)) problems.push(`Nothing in covers does ${c.id} ("${c.text}").`);

  const paths = form.files.map((f) => ({ path: pathOf(f.path), new: f.new }));
  if (paths.length === 0) problems.push("files is empty: name every file you will change or add.");
  for (const f of paths) {
    if (!f.path) problems.push("files has an empty path.");
    else if (f.new && exists(f.path)) problems.push(`${f.path} is marked new, but it is already on the default branch.`);
    else if (!f.new && !exists(f.path)) problems.push(`${f.path} is not on the default branch. Check the path, or mark it new.`);
    if (f.path && isRule(f.path)) problems.push(`${f.path} judges the work: a rule change goes in exam, not files.`);
  }

  if (form.properties.length === 0 && !form.noTestsWhy?.trim())
    problems.push("properties is empty: give the claims tests will check, or say in noTestsWhy why the change needs none.");
  form.properties.forEach((p, i) => {
    const name = `Property ${i + 1}`;
    if (!p.when.trim() || !p.result.trim() || !p.why.trim()) problems.push(`${name} needs when, result and why, each said.`);
    if (p.behavior === "existing" && p.code.length === 0) problems.push(`${name} is existing, so it checks code that is there: name its file and name in code.`);
    for (const c of p.code) {
      const file = pathOf(c.file);
      if (!c.name.trim()) problems.push(`${name} names ${c.file} with no name in it.`);
      else if (!exists(file) && !paths.some((f) => f.path === file)) problems.push(`${name} checks ${c.file}, which is neither on the default branch nor in files.`);
    }
  });

  const examPaths = form.exam.map((e) => pathOf(e.path));
  form.exam.forEach((e, i) => {
    const path = examPaths[i]!;
    if (!path) problems.push(`Exam change ${i + 1} has no path.`);
    else if (!isRule(path)) problems.push(`${path} is not a rule file: it goes in files, and the builder changes it.`);
    else if (examPaths.indexOf(path) !== i) problems.push(`${path} is in exam twice: say each file's change once.`);
    if (!e.change.trim() || !e.why.trim()) problems.push(`Exam change ${i + 1} needs its change and why, each said.`);
  });

  if (form.tasks.length === 0) problems.push("tasks is empty: give one task for the whole plan, or split it.");
  if (form.tasks.length > MAX_TASKS) problems.push(`Split into at most ${MAX_TASKS} tasks, not ${form.tasks.length}.`);
  const planned = new Set(paths.map((f) => f.path));
  form.tasks.forEach((task, i) => {
    const name = `Task ${i + 1}`;
    if (!task.title.trim()) problems.push(`${name} has no title.`);
    if (task.criteria.length === 0 && task.files.length === 0) problems.push(`${name} has no done-when ids and no files.`);
    for (const id of task.criteria) if (!ids.has(id)) problems.push(`${name} names ${id}, which is not a done-when id.`);
    for (const file of task.files) if (!planned.has(pathOf(file))) problems.push(`${name} names ${file}, which is not in files.`);
  });
  if (form.tasks.length > 0) {
    for (const c of criteria) if (!form.tasks.some((task) => task.criteria.includes(c.id))) problems.push(`No task does ${c.id}.`);
    for (const path of planned) if (!form.tasks.some((task) => task.files.some((f) => pathOf(f) === path))) problems.push(`No task changes ${path}.`);
  }
  return problems;
};

/** The plan as the owner, the builder and the reviewer read it: the Markdown, then which part does each done-when line. Pure. */
export const planTextOf = (form: PlanForm, criteria: Criteria): string => {
  const covers = criteria.map((c: Criterion) => {
    const by = form.covers.filter((cover) => cover.criterion === c.id).map((cover) => cover.by.trim());
    return `- ${markOf(c)} — ${by.join("; ")}`;
  });
  const tasks =
    form.tasks.length > 1
      ? `\n\n**Tasks**, each built by a fresh builder, in order\n\n${tasksOf(form).map((t, i) => `${i + 1}. ${t.title} (${t.criteria.join(", ") || "no done-when line"})`).join("\n")}`
      : "";
  const properties = propertiesOf(form);
  const props = properties.length
    ? `\n\n**Properties**, each a test written before the build\n\n${properties.map((p) => `- ${p.id} (${p.behavior}): when ${p.when}, ${p.result}. Why: ${p.why}`).join("\n")}`
    : "";
  const exam = form.exam.length
    ? `\n\n**Rule changes**, landed first in a PR of their own, after your yes\n\n${form.exam.map((e) => `- \`${pathOf(e.path)}\`: ${e.change.trim()} (why: ${e.why.trim()})`).join("\n")}`
    : "";
  return `${form.plan.trim()}\n\n**Covers**\n\n${covers.join("\n")}${props}${exam}${tasks}`;
};

/** The plan's properties as the lane keeps them, numbered `p1`… in the plan's order (tea: the lane gives the ids). Pure. */
const propertiesOf = (form: PlanForm): ReadonlyArray<Property> =>
  form.properties.map((p, i) => ({
    id: `p${i + 1}`,
    when: p.when.trim(),
    result: p.result.trim(),
    why: p.why.trim(),
    behavior: p.behavior,
    code: p.code.map((c) => ({ file: pathOf(c.file), name: c.name.trim() })),
  }));

/** The properties and the api, as the Planned event keeps them. Pure. */
const testsOf = (form: PlanForm): { readonly properties?: readonly [Property, ...Property[]]; readonly api?: string } => {
  const [first, ...rest] = propertiesOf(form);
  const api = form.api?.trim();
  return { ...(first ? { properties: [first, ...rest] } : {}), ...(api ? { api } : {}) };
};

/** The rule changes as the lane keeps them, paths cleaned. Pure. */
const examOf = (form: PlanForm): { readonly exam?: readonly [ExamChange, ...ExamChange[]] } => {
  const [first, ...rest] = form.exam.map((e) => ({ path: pathOf(e.path), change: e.change.trim(), why: e.why.trim() }));
  return first ? { exam: [first, ...rest] } : {};
};

/** The form's tasks as the lane keeps them: trimmed, paths cleaned. Pure. */
const tasksOf = (form: PlanForm): ReadonlyArray<Task> =>
  form.tasks.map((t) => ({ title: t.title.trim(), criteria: t.criteria, files: t.files.map(pathOf) }));

/**
 * The lane's event for a plan form, or every reason it is refused. `ownerAsked`: the owner's note asked for changes,
 * so the done-when list may change too. Pure.
 */
export const eventOfPlan = (form: unknown, now: Criteria, ownerAsked: boolean, repo: RepoView): Answer => {
  let read: PlanForm;
  try {
    read = decodePlan(form);
  } catch (e) {
    return doesNotFit(e);
  }
  const revised = revise(now, read.doneWhen, ownerAsked);
  if ("refused" in revised) return { refused: `fix each of these:\n- ${revised.refused}\n` };
  const criteria = revised.criteria;
  const problems = checkPlan(read, criteria, repo);
  if (problems.length) return { refused: `fix each of these:\n${problems.map((p) => `- ${p}`).join("\n")}\n` };
  const [first, ...rest] = criteria;
  return {
    event: {
      _tag: "Planned",
      plan: planTextOf(read, criteria),
      ...testsOf(read),
      ...examOf(read),
      ...(read.tasks.length > 1 ? { tasks: tasksOf(read) } : {}),
      ...(criteria !== now ? { criteria: [first!, ...rest] } : {}),
    },
  };
};
