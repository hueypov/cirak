/**
 * The review step, run lean, as tea's (stages/review/sheet.ts, verdict.ts): code packs what the reviewer needs, a pure
 * gate stops runs that cannot help, the reviewer fills one sheet, and code works out the verdict from it. The reviewer
 * never says pass or fail.
 *
 *   rows      one per done-when line: met, not met, or could not be seen
 *   findings  what has to change, each with where it came from (a line, a rubric check, a deviation, a repo rule, or
 *             an owner's decision), the fault, where it is, what shows it, and what has to be true to close it
 *   skipped   what the reviewer did not look at, and why
 *
 * A finding no line covers becomes a line of its own (criteria.ts, `withFound`). A finding against an owner's decision
 * fails nothing: the owner hears both sides and says which stands.
 *
 * The reviewer is a different session from the builder, sees the code at the head in its own folder, and can only
 * read: Read, Grep, Glob. It never approves on GitHub; code keeps its verdict on the lane.
 */
import { spawnSync } from "node:child_process";
import { Schema } from "effect";
import { type Criteria, listOf } from "./criteria.ts";
import type { Event } from "./lane.ts";
import { fetchBase } from "./local.ts";
import { type Kind, KINDS, kindOf, kindsOf, type Rubric, rubricFor } from "./rubric.ts";

export type ChangedFile = { readonly path: string; readonly added: number; readonly removed: number; readonly kind: Kind };

/** A question the owner answered before the plan, under an id (`q1`, …) a finding can name. */
export type Decision = { readonly id: string; readonly ask: string; readonly answer: string };

/** Everything the reviewer is handed, read by code. */
export type ReviewPack = {
  readonly issue: { readonly number: number; readonly title: string; readonly body: string };
  /** What is reviewed, in words: "PR #12", or the lane's branch before it has one. */
  readonly change: string;
  readonly head: string;
  readonly criteria: Criteria;
  readonly plan: string;
  /** Where the builder and fixers say they left the plan. */
  readonly deviations: ReadonlyArray<string>;
  /** What the owner decided before the plan: a finding may say one is wrong. */
  readonly decisions: ReadonlyArray<Decision>;
  /** The checks that passed at `head`. */
  readonly checks: ReadonlyArray<string>;
  /** Mutants of the added lines no test caught: where the tests may be weak. */
  readonly mutants: ReadonlyArray<string>;
  readonly files: ReadonlyArray<ChangedFile>;
  readonly diff: string;
  /** The repo's rules for agents, as committed on the default branch: a change cannot loosen what it is judged by. */
  readonly rules: ReadonlyArray<{ readonly file: string; readonly text: string }>;
  /** One rubric for each kind of file the change touches. */
  readonly rubrics: ReadonlyArray<Rubric>;
};

export const RULE_FILES = ["AGENTS.md", "CLAUDE.md", ".kalfa/kalfa.toml"];

/** A diff longer than this is not one review's work: the lane stops and asks. */
export const MAX_DIFF = 300_000;

const git = (root: string, ...args: ReadonlyArray<string>) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

/** Reads the pack from the project's git: the change at `head`, a commit it has, against the default branch. Throws if git cannot. */
export const packReview = (root: string, given: Omit<ReviewPack, "files" | "diff" | "rules" | "rubrics">): ReviewPack => {
  const base = fetchBase(root);
  const head = given.head;
  if (git(root, "cat-file", "-e", `${head}^{commit}`).status !== 0) throw new Error(`${given.change} is at ${head}, which this project's git does not have`);
  const range = `${base}...${head}`;
  const numstat = git(root, "diff", "--numstat", range);
  if (numstat.status !== 0) throw new Error(`git diff failed: ${numstat.stderr.trim()}`);
  const files = numstat.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [added, removed, ...rest] = line.split("\t");
      const path = rest.join("\t");
      return { path, added: Number(added) || 0, removed: Number(removed) || 0, kind: kindOf(path) };
    });
  const diff = git(root, "diff", range).stdout;
  const onBase = (file: string) => {
    const shown = git(root, "show", `${base}:${file}`);
    return shown.status === 0 && shown.stdout.trim() ? shown.stdout : null;
  };
  const rules = RULE_FILES.flatMap((file) => {
    const text = onBase(file);
    return text ? [{ file, text }] : [];
  });
  const rubrics = kindsOf(files.map((f) => f.path)).map((kind) => rubricFor(kind, onBase));
  return { ...given, head, files, diff, rules, rubrics };
};

/** Why no reviewer should start on this pack, or null when one should. Pure. */
export const gateReview = (pack: ReviewPack): string | null => {
  if (pack.files.length === 0) return `${pack.change} changes no file: nothing to review`;
  if (pack.diff.length > MAX_DIFF)
    return `${pack.change}'s diff is ${pack.diff.length} characters, more than one review can read well (${MAX_DIFF}). Split it, then resume.`;
  return null;
};

/** A fence longer than any run of backticks in the text, so nothing inside can close it. */
export const fenced = (text: string, lang = "") => {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${lang}\n${text.replace(/\n+$/, "")}\n${fence}`;
};

/** What the reviewer is sent. Pure: the same pack gives the same text. */
export const reviewPrompt = (pack: ReviewPack): string =>
  [
    `You review one change, ${pack.change}, at ${pack.head}. Your working folder holds the code at that commit. You can read any file in it (Read, Grep, Glob); you cannot change anything.`,
    `Think first, answer last. Read the diff, then open whatever files you need to judge it in context. You fill a sheet; code works out pass or fail from it, so grade honestly and do not soften.`,
    [
      `The sheet has three parts.`,
      `rows: one per done-when line, by its id. "pass": where holds the lines that meet it, and says how you know (name the test that proves it). "fail": where holds the lines that show it is not met (none if what it asks for is not there at all), and a finding from that line says what has to change. "unseen": you could not see what you needed; says what, and why. A pass with a limit ("all of it, except …") is not a pass: grade it fail with a finding, or unseen. limit is null on every row you hand back.`,
      `findings: only what must change before merge, then any decision you think is wrong. Taste and small improvements are not findings. Each one has:`,
      `- kind: which kind of file it is about, one of ${pack.rubrics.map((r) => r.kind).join(", ")}.`,
      `- source and ref, where it came from: "criterion" (ref: the line's id) for a line not met; "check" (ref: a standing check's name from that kind's rubric) for what no line names; "deviation" (ref: the deviation in a few words) for one the builder should not have made, or a change nobody declared; "rule" (file: the rule's file, ref: the rule in a few words) for a repo rule the change breaks; "decision" (ref: its id) when you think one of the owner's decisions below is wrong. A decision finding fails nothing: the owner hears both sides. file is null unless source is "rule".`,
      `- fault: what is wrong, in a sentence or two. Only the fault: no proof, no fix.`,
      `- at: the lines it is in, or null when it is something missing.`,
      `- proof: what shows it: what you read or worked out.`,
      `- wants: what has to be true for it to be closed. Not how to write the fix.`,
      `- seen: "ran" if you ran it and saw it, "read" if you worked it out from reading, null if neither.`,
      `skipped: what you did not look at, and why. Empty when you looked at all of it.`,
    ].join("\n"),
    `The rows are not the whole job. Then hunt for what no row names: bugs, broken edge cases (other inputs, case, empty, very long, wrong order), and breaches of the rubrics and the repo's rules. Try the change's code on inputs the tests do not use.`,
    `## Issue #${pack.issue.number}: ${pack.issue.title}\n\n${fenced(pack.issue.body || "(no body)")}`,
    `## Done when\n\n${listOf(pack.criteria)}`,
    `## Plan the builder followed\n\n${fenced(pack.plan)}`,
    `## Where the builder says it left the plan\n\n${pack.deviations.length ? `Check each of these first. A deviation is fine when it is needed and correct.\n\n${fenced(pack.deviations.map((d) => `- ${d}`).join("\n"))}` : "Nowhere, it says. Still check the diff against the plan."}`,
    pack.decisions.length
      ? `## The owner's decisions\n\nThe owner settled these before the plan. Hold the change to them; if you think one is wrong, say so in a "decision" finding.\n\n${fenced(pack.decisions.map((d) => `${d.id}: ${d.ask}\n  answer: ${d.answer}`).join("\n"))}`
      : "",
    ...pack.rubrics.map((r) => `## Rubric for ${r.kind} files (checks: ${r.ids.join(", ")})\n\n${fenced(r.text)}`),
    `## Checks that passed at this commit\n\n${pack.checks.length ? pack.checks.map((c) => `- ${c}`).join("\n") : "(none set)"}`,
    ...(pack.mutants.length
      ? [
          `## Mutants no test caught\n\nCode changed the new lines in these small ways and every test still passed. Most are harmless; one that hides a real gap in a done-when line's test is a finding.\n\n${fenced(pack.mutants.map((m) => `- ${m}`).join("\n"))}`,
        ]
      : []),
    pack.rules.length
      ? `## The repo's rules, as committed on the default branch\n\nHold the change to these. Ignore the parts about tools, agents and workflow; they are not about the change.\n\n${pack.rules.map((r) => `### ${r.file}\n\n${fenced(r.text)}`).join("\n\n")}`
      : "",
    `## Changed files\n\n${pack.files.map((f) => `- ${f.path} (+${f.added} -${f.removed}, ${f.kind})`).join("\n")}`,
    `## Diff\n\n${fenced(pack.diff, "diff")}`,
    `Answer with the sheet: rows (one per done-when id), then findings, then skipped.`,
  ]
    .filter(Boolean)
    .join("\n\n");

// ---------------------------------------------------------------- the form, as the reviewer writes it

/** Lines of one file at the head: from `first` to `last`, counted from 1. */
const Place = Schema.Struct({ file: Schema.String, first: Schema.Number, last: Schema.Number });
export type Place = typeof Place.Type;

const FormRow = Schema.Struct({
  id: Schema.String,
  grade: Schema.Literals(["pass", "fail", "unseen"]),
  where: Schema.Array(Place),
  says: Schema.String,
  limit: Schema.NullOr(Schema.String),
});

const SOURCES = ["criterion", "check", "deviation", "rule", "decision"] as const;

const Found = Schema.Struct({
  kind: Schema.Literals(KINDS),
  source: Schema.Literals(SOURCES),
  ref: Schema.String,
  file: Schema.NullOr(Schema.String),
  fault: Schema.String,
  at: Schema.NullOr(Place),
  proof: Schema.String,
  wants: Schema.String,
  seen: Schema.NullOr(Schema.Literals(["ran", "read"])),
});

const Skipped = Schema.Struct({ what: Schema.String, why: Schema.String });

const Form = Schema.Struct({ rows: Schema.Array(FormRow), findings: Schema.Array(Found), skipped: Schema.Array(Skipped) });
export type Form = typeof Form.Type;
const decodeForm = Schema.decodeUnknownSync(Form);

const placeForm = {
  type: "object",
  properties: { file: { type: "string" }, first: { type: "integer" }, last: { type: "integer" } },
  required: ["file", "first", "last"],
  additionalProperties: false,
} as const;

/** The form's JSON Schema, for the runner. */
export const reviewForm = {
  type: "object",
  properties: {
    rows: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          grade: { type: "string", enum: ["pass", "fail", "unseen"] },
          where: { type: "array", items: placeForm },
          says: { type: "string" },
          limit: { type: ["string", "null"] },
        },
        required: ["id", "grade", "where", "says", "limit"],
        additionalProperties: false,
      },
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: [...KINDS] },
          source: { type: "string", enum: [...SOURCES] },
          ref: { type: "string" },
          file: { type: ["string", "null"] },
          fault: { type: "string" },
          at: { anyOf: [placeForm, { type: "null" }] },
          proof: { type: "string" },
          wants: { type: "string" },
          seen: { anyOf: [{ type: "string", enum: ["ran", "read"] }, { type: "null" }] },
        },
        required: ["kind", "source", "ref", "file", "fault", "at", "proof", "wants", "seen"],
        additionalProperties: false,
      },
    },
    skipped: {
      type: "array",
      items: {
        type: "object",
        properties: { what: { type: "string" }, why: { type: "string" } },
        required: ["what", "why"],
        additionalProperties: false,
      },
    },
  },
  required: ["rows", "findings", "skipped"],
  additionalProperties: false,
} as const;

// ---------------------------------------------------------------- the sheet, checked

/** Where a finding came from. A decision finding fails nothing. */
export type From =
  | { readonly source: "criterion"; readonly id: string }
  | { readonly source: "check"; readonly name: string }
  | { readonly source: "deviation"; readonly about: string }
  | { readonly source: "rule"; readonly file: string; readonly rule: string }
  | { readonly source: "decision"; readonly id: string };

export type Finding = {
  readonly kind: Kind;
  readonly from: From;
  readonly fault: string;
  readonly at: Place | null;
  readonly proof: string;
  readonly wants: string;
  readonly seen: "ran" | "read" | null;
};

/** A row, checked: a pass that got here is a whole pass. */
export type Graded = { readonly id: string; readonly grade: "pass" | "fail" | "unseen"; readonly where: ReadonlyArray<Place>; readonly says: string };

export type Sheet = {
  readonly rows: ReadonlyArray<Graded>;
  readonly findings: ReadonlyArray<Finding>;
  readonly skipped: ReadonlyArray<{ readonly what: string; readonly why: string }>;
};

/** What a form is read against. */
export type Brief = Pick<ReviewPack, "criteria" | "decisions" | "rubrics"> & { readonly ruleFiles: ReadonlyArray<string> };

export const briefOf = (pack: ReviewPack): Brief => ({
  criteria: pack.criteria,
  decisions: pack.decisions,
  rubrics: pack.rubrics,
  ruleFiles: pack.rules.map((r) => r.file),
});

const badPlace = (p: Place) => !(Number.isInteger(p.first) && Number.isInteger(p.last) && p.first >= 1 && p.last >= p.first);

const fromOf = (f: Form["findings"][number]): From => {
  switch (f.source) {
    case "criterion":
      return { source: "criterion", id: f.ref.trim() };
    case "check":
      return { source: "check", name: f.ref.trim() };
    case "deviation":
      return { source: "deviation", about: f.ref.trim() };
    case "rule":
      return { source: "rule", file: (f.file ?? "").trim(), rule: f.ref.trim() };
    case "decision":
      return { source: "decision", id: f.ref.trim() };
  }
};

/**
 * Every reason a form does not hold together against the brief, one sentence each (tea's `formProblems`). This is
 * about the form, never about whether the review is right. Pure.
 */
export const formProblems = (form: Form, brief: Brief): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  const ids = brief.criteria.map((c) => c.id);
  for (const id of ids) {
    const count = form.rows.filter((r) => r.id === id).length;
    if (count !== 1) problems.push(count === 0 ? `${id} has no row.` : `${id} has ${count} rows.`);
  }
  const fromLine = (id: string) => form.findings.filter((f) => f.source === "criterion" && f.ref.trim() === id).length;
  for (const row of form.rows) {
    if (!ids.includes(row.id)) problems.push(`row ${row.id} is not a done-when id (${ids.join(", ")}).`);
    if (row.where.some(badPlace)) problems.push(`the row for ${row.id} names lines that are not lines.`);
    if (!row.says.trim()) problems.push(`${row.id} does not say how you know.`);
    if (row.grade === "pass" && row.where.length === 0) problems.push(`${row.id} passes with nothing in where: point to the lines that meet it.`);
    if (row.grade === "pass" && row.limit !== null)
      problems.push(`${row.id} passes with a limit (${JSON.stringify(row.limit)}). A limit is never a pass: grade it fail, with a finding for what is not met, or unseen.`);
    if (row.grade === "fail" && fromLine(row.id) === 0) problems.push(`${row.id} is graded fail, and no finding from it says what has to change.`);
    if (row.grade === "pass" && fromLine(row.id) > 0) problems.push(`${row.id} is graded pass, and a finding comes from it.`);
  }
  const owed = brief.rubrics.map((r) => r.kind);
  for (const f of form.findings) {
    const name = `the finding "${f.fault.slice(0, 60)}"`;
    const from = fromOf(f);
    if (!owed.includes(f.kind)) problems.push(`${name} is about ${f.kind} files, and the change owes only ${owed.join(", ")}.`);
    if (from.source === "criterion" && !ids.includes(from.id)) problems.push(`${name} comes from ${from.id}, which is not a done-when id.`);
    if (from.source === "check") {
      const checks = brief.rubrics.find((r) => r.kind === f.kind)?.ids ?? [];
      if (!checks.includes(from.name)) problems.push(`${name} names check "${from.name}", which is not in the ${f.kind} rubric (${checks.join(", ")}).`);
    }
    if (from.source === "deviation" && !from.about) problems.push(`${name} comes from a deviation, and does not say which.`);
    if (from.source === "rule" && !brief.ruleFiles.includes(from.file))
      problems.push(`${name} breaks a rule in "${from.file}", which is not one of the repo's rule files (${brief.ruleFiles.join(", ") || "none"}).`);
    if (from.source === "rule" && !from.rule) problems.push(`${name} breaks a rule, and does not say which.`);
    if (from.source === "decision" && !brief.decisions.some((d) => d.id === from.id))
      problems.push(`${name} goes against decision "${from.id}", and the owner made no such decision (${brief.decisions.map((d) => d.id).join(", ") || "none"}).`);
    if (from.source !== "rule" && f.file !== null) problems.push(`${name} gives a file, and only a "rule" finding has one.`);
    if (f.at !== null && badPlace(f.at)) problems.push(`${name} names lines that are not lines.`);
    if (!f.fault.trim() || !f.wants.trim()) problems.push(`${name} does not say what is wrong, or what it wants.`);
  }
  return problems;
};

/** A finding's text on the lane and the issue. A rubric check's opens `[name] `, so `ruleOf` reads it back. Pure. */
export const findingText = (f: Finding): string => {
  const head = (() => {
    switch (f.from.source) {
      case "criterion":
        return `${f.from.id} not met`;
      case "check":
        return `[${f.from.name}]`;
      case "deviation":
        return `deviation (${f.from.about})`;
      case "rule":
        return `${f.from.file} rule (${f.from.rule})`;
      case "decision":
        return `decision ${f.from.id}`;
    }
  })();
  const at = f.at === null ? "" : ` ${f.at.file}:${f.at.first}${f.at.last === f.at.first ? "" : `-${f.at.last}`}`;
  return `${head}${at} — ${f.fault} — shows: ${f.proof}${f.seen ? ` (${f.seen})` : ""} — wants: ${f.wants}`;
};

/** The rubric check a finding was written under, or null for any other kind of finding. Pure. */
export const ruleOf = (finding: string): string | null => /^\[([a-z0-9][a-z0-9-]*)\] /.exec(finding)?.[1] ?? null;

/** A finding against a decision, both sides, for the owner who made it (tea's `againstWords`). Pure. */
const disputeOf = (f: Finding, decisions: ReadonlyArray<Decision>): string => {
  const from = f.from;
  const d = from.source === "decision" ? decisions.find((x) => x.id === from.id) : undefined;
  return `${d ? `You decided (${d.id}): ${d.ask} → ${d.answer}. ` : ""}The review says: ${f.fault} What shows it: ${f.proof} What it wants: ${f.wants}`;
};

/** A reviewer's form, checked against the brief and made a sheet: its rows in the brief's order, a finding written twice kept once. Pure. */
export const readSheet = (form: unknown, brief: Brief): { readonly value: Sheet } | { readonly refused: string } => {
  let read: Form;
  try {
    read = decodeForm(form);
  } catch (e) {
    return { refused: `the sheet does not fit: ${e instanceof Error ? e.message : String(e)}` };
  }
  const problems = formProblems(read, brief);
  if (problems.length) return { refused: `fix each of these:\n${problems.map((p) => `- ${p}`).join("\n")}\n` };
  const findings = new Map<string, Finding>();
  for (const f of read.findings) {
    const finding: Finding = { kind: f.kind, from: fromOf(f), fault: f.fault.trim(), at: f.at, proof: f.proof.trim(), wants: f.wants.trim(), seen: f.seen };
    const key = JSON.stringify([finding.kind, finding.from, finding.at?.file ?? null, finding.fault.toLowerCase().replace(/\s+/g, " ")]);
    if (!findings.has(key)) findings.set(key, finding);
  }
  return {
    value: {
      rows: brief.criteria.flatMap((c) => read.rows.filter((r) => r.id === c.id).map(({ limit: _, ...row }) => row)),
      findings: [...findings.values()],
      skipped: read.skipped.filter((s) => s.what.trim()),
    },
  };
};

/**
 * The verdict, worked out from the sheet by code (tea's `verdictOf`, `criteriaOf`, `rowsOf`): a failed row, or an open
 * finding (not against a decision, and not under a check the owner's ratings made advice only), sends the work to a fix
 * round, and each such finding no line covers becomes a line of its own. With none, a row nobody could see stops for
 * the owner. Otherwise it passes, at each line's current version. Findings against a decision go to the owner either
 * way. Pure.
 */
export const verdictOf = (sheet: Sheet, sha: string, brief: Pick<Brief, "criteria" | "decisions">, advise: ReadonlySet<string> = new Set()): Event => {
  const advised = (f: Finding) => f.from.source === "check" && advise.has(f.from.name);
  const against = sheet.findings.filter((f) => f.from.source === "decision");
  const blocking = sheet.findings.filter((f) => f.from.source !== "decision" && !advised(f));
  const advice = sheet.findings.filter(advised).map(findingText);
  const disputes = against.map((f) => disputeOf(f, brief.decisions));
  const skipped = sheet.skipped.map((s) => `${s.what} — ${s.why}`);
  const [d0, ...dRest] = disputes;
  const extra = {
    ...(advice.length ? { advice } : {}),
    ...(d0 !== undefined ? { disputes: [d0, ...dRest] as const } : {}),
    ...(skipped.length ? { skipped } : {}),
  };
  const [first, ...rest] = blocking.map(findingText);
  if (first !== undefined) {
    const found = [...new Set(blocking.filter((f) => f.from.source !== "criterion").map((f) => f.wants))];
    const rows = brief.criteria.flatMap((c) => {
      const row = sheet.rows.find((r) => r.id === c.id);
      if (!row || row.grade === "unseen") return [];
      const held = blocking.some((f) => f.from.source === "criterion" && f.from.id === c.id);
      return [{ id: c.id, version: c.version, grade: row.grade === "pass" && !held ? ("pass" as const) : ("fail" as const) }];
    });
    return { _tag: "ReviewFailed", sha, findings: [first, ...rest], rows, ...(found.length ? { found } : {}), ...extra };
  }
  const unseen = sheet.rows.filter((r) => r.grade === "unseen");
  if (unseen.length)
    return {
      _tag: "Stuck",
      reason: `the review could not see enough to pass ${unseen.map((r) => `${r.id} (${r.says})`).join("; ")}.${disputes.length ? ` It also questions your decisions: ${disputes.join(" ")}` : ""} Look, then resume.`,
    };
  return { _tag: "ReviewPassed", sha, judged: brief.criteria.map((c) => ({ id: c.id, version: c.version })), ...extra };
};

/** One reviewer's form as the lane's event, or why it is refused. Pure. */
export const eventOfReview = (
  form: unknown,
  sha: string,
  brief: Brief,
  advise: ReadonlySet<string> = new Set(),
): { readonly event: Event } | { readonly refused: string } => {
  const read = readSheet(form, brief);
  return "value" in read ? { event: verdictOf(read.value, sha, brief, advise) } : read;
};

/** The owner's answers to triage's questions, as decisions `q1`, `q2`, … in the order asked. Pure. */
export const decisionsOf = (events: ReadonlyArray<Event>): ReadonlyArray<Decision> => {
  const out: Array<Decision> = [];
  let asked: string | null = null;
  for (const e of events) {
    if (e._tag === "Asked") asked = e.question;
    if (e._tag === "Answered" && asked !== null) {
      out.push({ id: `q${out.length + 1}`, ask: asked, answer: e.answer });
      asked = null;
    }
  }
  return out;
};
