/**
 * The review step, run lean: code packs what the reviewer needs, a pure gate stops runs that cannot help, the reviewer
 * fills one sheet (a row per done-when line, findings under the rubric's rule ids), and code works out the verdict
 * from it. The reviewer never says pass or fail.
 *
 * The reviewer is a different session from the builder, sees the code at the PR's head in its own folder, and can
 * only read: Read, Grep, Glob. It never approves on GitHub; code keeps its verdict on the lane.
 */
import { spawnSync } from "node:child_process";
import { Schema } from "effect";
import { type Criteria, listOf } from "./criteria.ts";
import type { Event } from "./lane.ts";
import { chooseRubric, RUBRIC_FILE, type Rubric } from "./rubric.ts";
import { fetchBase } from "./local.ts";

export type ChangedFile = { readonly path: string; readonly added: number; readonly removed: number };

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
  /** The checks that passed at `head`. */
  readonly checks: ReadonlyArray<string>;
  /** Mutants of the added lines no test caught: where the tests may be weak. */
  readonly mutants: ReadonlyArray<string>;
  readonly files: ReadonlyArray<ChangedFile>;
  readonly diff: string;
  /** The repo's rules for agents, as committed on the default branch: a change cannot loosen what it is judged by. */
  readonly rules: ReadonlyArray<{ readonly file: string; readonly text: string }>;
  /** What the review holds the change to beyond its done-when lines: the repo's rubric on the default branch, or çırak's. */
  readonly rubric: Rubric;
};

export const RULE_FILES = ["AGENTS.md", "CLAUDE.md", ".kalfa/kalfa.toml"];

/** A diff longer than this is not one review's work: the lane stops and asks. */
export const MAX_DIFF = 300_000;

const git = (root: string, ...args: ReadonlyArray<string>) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

/** Reads the pack from the project's git: the change at `head`, a commit it has, against the default branch. Throws if git cannot. */
export const packReview = (root: string, given: Omit<ReviewPack, "files" | "diff" | "rules" | "rubric">): ReviewPack => {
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
      const [added, removed, ...path] = line.split("\t");
      return { path: path.join("\t"), added: Number(added) || 0, removed: Number(removed) || 0 };
    });
  const diff = git(root, "diff", range).stdout;
  const rules = RULE_FILES.flatMap((file) => {
    const shown = git(root, "show", `${base}:${file}`);
    return shown.status === 0 && shown.stdout.trim() ? [{ file, text: shown.stdout }] : [];
  });
  const own = git(root, "show", `${base}:${RUBRIC_FILE}`);
  return { ...given, head, files, diff, rules, rubric: chooseRubric(own.status === 0 ? own.stdout : null) };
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
/** What one of several reviewers spends most of its reading on, when a big change gets more than one. */
export const FOCUSES = [
  "correctness: bugs, edge cases, wrong results, crashes, error handling",
  "tests: does each done-when line and each new behavior have a test that would fail without the change; are the tests themselves right",
  "the rubric and the repo's rules: smallest change, no secrets, no silent catch, and every rule in AGENTS.md and CLAUDE.md",
] as const;

export const reviewPrompt = (pack: ReviewPack, focus: string | null = null): string =>
  [
    `You review one change, ${pack.change}, at ${pack.head}. Your working folder holds the code at that commit. You can read any file in it (Read, Grep, Glob); you cannot change anything.`,
    `Think first, answer last. Read the diff, then open whatever files you need to judge it in context. You fill a sheet; code works out pass or fail from it, so grade honestly and do not soften.`,
    `The sheet has one row per done-when line, by its id: "pass" with the lines that meet it (where: "path:line" or "path:first-last") and the test that proves it; "fail" with what is missing; "unseen" when you could not see what you needed (say what). A pass with a limit ("all of it, except …") is not a pass: write the limit in limit, or grade it fail.`,
    `The rows are not the whole job. Then hunt for what no row names: bugs, broken edge cases (other inputs, case, empty, very long, wrong order), and breaches of the rubric and the repo's rules. Try the change's code on inputs the tests do not use. Each goes in findings, under one rule id from the rubric below: only what must change before merge. Taste and small improvements are not findings.`,
    `## Issue #${pack.issue.number}: ${pack.issue.title}\n\n${fenced(pack.issue.body || "(no body)")}`,
    `## Done when\n\n${listOf(pack.criteria)}`,
    `## Plan the builder followed\n\n${fenced(pack.plan)}`,
    `## Where the builder says it left the plan\n\n${pack.deviations.length ? `Check each of these first. A deviation is fine when it is needed and correct.\n\n${fenced(pack.deviations.map((d) => `- ${d}`).join("\n"))}` : "Nowhere, it says. Still check the diff against the plan."}`,
    `## Rubric (rule ids: ${pack.rubric.ids.join(", ")})\n\n${fenced(pack.rubric.text)}`,
    `## Checks that passed at this commit\n\n${pack.checks.length ? pack.checks.map((c) => `- ${c}`).join("\n") : "(none set)"}`,
    ...(pack.mutants.length
      ? [
          `## Mutants no test caught\n\nCode changed the new lines in these small ways and every test still passed. Most are harmless; one that hides a real gap in a done-when line's test is a finding.\n\n${fenced(pack.mutants.map((m) => `- ${m}`).join("\n"))}`,
        ]
      : []),
    pack.rules.length
      ? `## The repo's rules, as committed on the default branch\n\nHold the change to these. Ignore the parts about tools, agents and workflow; they are not about the change.\n\n${pack.rules.map((r) => `### ${r.file}\n\n${fenced(r.text)}`).join("\n\n")}`
      : "",
    `## Changed files\n\n${pack.files.map((f) => `- ${f.path} (+${f.added} -${f.removed})`).join("\n")}`,
    `## Diff\n\n${fenced(pack.diff, "diff")}`,
    focus
      ? `## Your focus for this run\n\nOther reviewers read this same commit, each with its own focus. Still fill the whole sheet: every done-when id gets a row. But spend most of your reading on: ${focus}.`
      : "",
    `Answer with the sheet: rows (one per done-when id), then findings.`,
  ]
    .filter(Boolean)
    .join("\n\n");

const Row = Schema.Struct({
  id: Schema.String,
  grade: Schema.Literals(["pass", "fail", "unseen"]),
  where: Schema.Array(Schema.String),
  test: Schema.NullOr(Schema.String),
  says: Schema.String,
  limit: Schema.NullOr(Schema.String),
});
const Finding = Schema.Struct({
  rule: Schema.String,
  path: Schema.NonEmptyString,
  line: Schema.NullOr(Schema.Int),
  what: Schema.NonEmptyString,
  why: Schema.NonEmptyString,
});
const Sheet = Schema.Struct({ rows: Schema.Array(Row), findings: Schema.Array(Finding) });
export type Sheet = typeof Sheet.Type;
const decodeSheet = Schema.decodeUnknownSync(Sheet);

/** The sheet's JSON Schema, for the runner. */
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
          where: { type: "array", items: { type: "string" } },
          test: { type: ["string", "null"] },
          says: { type: "string" },
          limit: { type: ["string", "null"] },
        },
        required: ["id", "grade", "where", "test", "says", "limit"],
        additionalProperties: false,
      },
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          rule: { type: "string" },
          path: { type: "string" },
          line: { type: ["integer", "null"] },
          what: { type: "string" },
          why: { type: "string" },
        },
        required: ["rule", "path", "line", "what", "why"],
        additionalProperties: false,
      },
    },
  },
  required: ["rows", "findings"],
  additionalProperties: false,
} as const;

/** Every reason a sheet cannot be read against this review's criteria and rubric, one sentence each. Pure. */
export const sheetProblems = (sheet: Sheet, criteria: Criteria, rubric: Rubric): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  const ids = new Set(criteria.map((c) => c.id));
  const seen = new Set<string>();
  for (const row of sheet.rows) {
    if (!ids.has(row.id)) problems.push(`row ${row.id} is not a done-when id (${[...ids].join(", ")}).`);
    else if (seen.has(row.id)) problems.push(`${row.id} has more than one row.`);
    seen.add(row.id);
    if (row.grade === "pass" && row.where.every((w) => !w.trim())) problems.push(`${row.id} passes with nothing in where: point to the lines that meet it.`);
    if (row.grade === "pass" && row.limit !== null && row.limit.trim()) problems.push(`${row.id} passes with a limit ("${row.limit}"): a limit is not a pass; grade it fail.`);
    if (!row.says.trim()) problems.push(`${row.id} does not say how you know.`);
  }
  for (const c of criteria) if (!seen.has(c.id)) problems.push(`${c.id} has no row.`);
  for (const f of sheet.findings)
    if (!rubric.ids.includes(f.rule)) problems.push(`a finding names rule "${f.rule}", which is not in the rubric (${rubric.ids.join(", ")}).`);
  return problems;
};

/** How a finding is written on the lane and the issue: `[rule] path:line — what — why`. `ruleOf` reads it back. */
const findingText = (f: Sheet["findings"][number]) => `[${f.rule}] ${f.path}${f.line === null ? "" : `:${f.line}`} — ${f.what} — ${f.why}`;

/** The rubric rule a finding was written under, or null for a done-when row that was not met. Pure. */
export const ruleOf = (finding: string): string | null => /^\[([a-z0-9][a-z0-9-]*)\] /.exec(finding)?.[1] ?? null;

/** A reviewer's form, read and checked against this review's criteria and rubric. Pure. */
export const readSheet = (form: unknown, criteria: Criteria, rubric: Rubric): { readonly value: Sheet } | { readonly refused: string } => {
  let sheet: Sheet;
  try {
    sheet = decodeSheet(form);
  } catch (e) {
    return { refused: `the sheet does not fit: ${e instanceof Error ? e.message : String(e)}` };
  }
  const problems = sheetProblems(sheet, criteria, rubric);
  return problems.length ? { refused: `fix each of these:\n${problems.map((p) => `- ${p}`).join("\n")}\n` } : { value: sheet };
};

const worst = { fail: 2, unseen: 1, pass: 0 } as const;

/**
 * Several reviewers' sheets as one: a row passes only if every reviewer passed it (a fail beats an unseen); findings
 * are joined, the same rule at the same place kept once. Pure.
 */
export const joinSheets = (sheets: ReadonlyArray<Sheet>): Sheet => {
  const rows = new Map<string, Sheet["rows"][number]>();
  for (const sheet of sheets)
    for (const row of sheet.rows) {
      const had = rows.get(row.id);
      if (!had || worst[row.grade] > worst[had.grade]) rows.set(row.id, row);
    }
  const findings = new Map<string, Sheet["findings"][number]>();
  for (const sheet of sheets) for (const f of sheet.findings) findings.set(`${f.rule} ${f.path}:${f.line ?? ""}`, findings.get(`${f.rule} ${f.path}:${f.line ?? ""}`) ?? f);
  return { rows: [...rows.values()], findings: [...findings.values()] };
};

/**
 * The verdict, worked out from the sheet by code: a row that failed, or a finding under a rule that blocks, sends the PR
 * to a fix round; a row the reviewer could not see, with nothing else wrong, stops for the owner; otherwise it passes,
 * at each criterion's current version, with the findings of rules that only advise carried as advice. Pure.
 */
export const verdictOf = (sheet: Sheet, sha: string, criteria: Criteria, advise: ReadonlySet<string> = new Set()): Event => {
  const failed = sheet.rows.filter((r) => r.grade === "fail").map((r) => `${r.id} not met — ${r.says}`);
  const blocking = sheet.findings.filter((f) => !advise.has(f.rule)).map(findingText);
  const advice = sheet.findings.filter((f) => advise.has(f.rule)).map(findingText);
  const open = [...failed, ...blocking];
  if (open.length) return { _tag: "ReviewFailed", sha, findings: [open[0]!, ...open.slice(1)] };
  const unseen = sheet.rows.filter((r) => r.grade === "unseen");
  if (unseen.length)
    return { _tag: "Stuck", reason: `the review could not see enough to pass ${unseen.map((r) => `${r.id} (${r.says})`).join("; ")}. Look, then resume.` };
  return {
    _tag: "ReviewPassed",
    sha,
    judged: criteria.map((c) => ({ id: c.id, version: c.version })),
    ...(advice.length ? { advice } : {}),
  };
};

/** One reviewer's form as the lane's event, or why it is refused. Pure. */
export const eventOfReview = (
  form: unknown,
  sha: string,
  criteria: Criteria,
  rubric: Rubric,
  advise: ReadonlySet<string> = new Set(),
): { readonly event: Event } | { readonly refused: string } => {
  const read = readSheet(form, criteria, rubric);
  return "value" in read ? { event: verdictOf(read.value, sha, criteria, advise) } : read;
};
