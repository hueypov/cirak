/**
 * The files that judge the work: the rules agents follow, çırak's settings, the rubric, CI and mutation settings. A
 * change may not loosen what it is judged by on its own, so one that touches these, or switches a mutant off with a
 * `Stryker disable` comment, merges only after the owner's yes, with each place named.
 */
import { Schema } from "effect";
import { patternOf } from "./codeowners.ts";
import { type Criteria, criteriaOf } from "./criteria.ts";
import { fillBrief, loadBrief } from "./prompts.ts";
import { ownerWords, type Decision, type Ticket } from "./review.ts";
import { ticketSlot } from "./testwriter.ts";

/** CODEOWNERS-style patterns; a repo adds its own with `[exam] paths`. */
export const EXAM_PATHS = [
  "AGENTS.md",
  "CLAUDE.md",
  "/.cirak.toml",
  "/.cirak/",
  "/.kalfa/",
  "/stryker.conf*",
  "/stryker.config.*",
  "/.github/workflows/",
  "/.github/CODEOWNERS",
  "/CODEOWNERS",
  "/docs/CODEOWNERS",
] as const;

/** An added line, where the change put it. */
export type Added = { readonly path: string; readonly line: number; readonly text: string };

/** Every line a unified diff (`git diff -U0`) adds, with its file and line number in the new text. Pure. */
export const addedLines = (diff: string): ReadonlyArray<Added> => {
  const added: Array<Added> = [];
  let path: string | null = null;
  let line = 0;
  for (const row of diff.split("\n")) {
    if (row.startsWith("+++ ")) path = row === "+++ /dev/null" ? null : row.slice(4).replace(/^b\//, "");
    else if (row.startsWith("@@")) line = Number(/\+(\d+)/.exec(row)?.[1] ?? 0);
    else if (row.startsWith("+") && path !== null) added.push({ path, line: line++, text: row.slice(1) });
    else if (row.startsWith(" ")) line++;
  }
  return added;
};

/**
 * Why the owner must say yes before this merges, from the changed files and the diff; empty when nothing judges itself.
 * `planned`: the one path that needs no yes, the planned record's numbered name when the PR newly adds it (the owner
 * said yes to it with the plan). Pure.
 */
export const examReasons = (
  files: ReadonlyArray<string>,
  diff: string,
  extra: ReadonlyArray<string>,
  planned: string | null = null,
): ReadonlyArray<string> => {
  const patterns = [...EXAM_PATHS, ...extra].map(patternOf);
  const judged = files.filter((path) => path !== planned && patterns.some((p) => p.test(path)));
  const disables = addedLines(diff).filter((a) => /Stryker\s+disable/i.test(a.text));
  return [
    ...(judged.length ? [`it changes files that judge the work: ${judged.join(", ")}`] : []),
    ...(disables.length ? [`it switches mutants off: ${disables.map((d) => `${d.path}:${d.line}`).join(", ")}`] : []),
  ];
};

/** Whether a path judges the work: çırak's list and the repo's `[exam] paths`. Pure. */
export const isRuleOf = (extra: ReadonlyArray<string>) => {
  const patterns = [...EXAM_PATHS, ...extra].map(patternOf);
  return (path: string): boolean => patterns.some((p) => p.test(path));
};

/**
 * One rule change the plan lists (tea: exam/machine.ts, `ExamChange`). Rule changes land first, in a PR of their own
 * that the owner says yes to, before any test or code: a builder never changes what judges it.
 */
export const ExamChange = Schema.Struct({ path: Schema.NonEmptyString, change: Schema.NonEmptyString, why: Schema.NonEmptyString });
export type ExamChange = typeof ExamChange.Type;

const ExamWritten = Schema.Struct({ files: Schema.Array(Schema.Struct({ path: Schema.String, text: Schema.String })) });
const decodeExam = Schema.decodeUnknownSync(ExamWritten);

export const examForm = {
  type: "object",
  properties: {
    stuck: { type: ["string", "null"] },
    files: {
      type: "array",
      items: { type: "object", properties: { path: { type: "string" }, text: { type: "string" } }, required: ["path", "text"], additionalProperties: false },
    },
  },
  required: ["files"],
  additionalProperties: false,
} as const;

/** The exam writer's files, or every problem: each listed file whole, and nothing else (tea: `examProblems`). Pure. */
export const readExam = (
  form: unknown,
  changes: ReadonlyArray<ExamChange>,
): { readonly value: ReadonlyArray<{ readonly path: string; readonly text: string }> } | { readonly refused: string } => {
  let read: typeof ExamWritten.Type;
  try {
    read = decodeExam(form);
  } catch (e) {
    return { refused: `the form does not fit: ${e instanceof Error ? e.message : String(e)}` };
  }
  const asked = new Set(changes.map((c) => c.path));
  const wrote = read.files.map((f) => f.path);
  const problems = [
    ...read.files.flatMap((f) => (asked.has(f.path) ? [] : [`\`${f.path}\` is not a change this plan lists.`])),
    ...wrote.flatMap((p, i) => (wrote.indexOf(p) === i ? [] : [`\`${p}\` is written twice.`])),
    ...changes.flatMap((c) => (wrote.includes(c.path) ? [] : [`\`${c.path}\` is listed, and you did not hand it back.`])),
  ];
  return problems.length ? { refused: `fix each of these:\n${problems.map((p) => `- ${p}`).join("\n")}` } : { value: read.files };
};

/** What the exam writer is sent: briefs/exam.md, each change, and on a redo what it was sent back for. Pure. */
export const examPrompt = (ask: {
  readonly issue: string;
  /** The issue's title, text and comments, from the forge. */
  readonly ticket?: Ticket;
  readonly decisions?: ReadonlyArray<Decision>;
  /** How to name the lane's base, which the folder holds. Missing: the default branch. */
  readonly base?: string;
  readonly changes: ReadonlyArray<ExamChange>;
  readonly redo: { readonly note: string; readonly files: ReadonlyArray<{ readonly path: string; readonly text: string }> } | null;
}): string =>
  // tea program.ts:1089 tells the exam step ticket, changes, sent_back and folder.
  fillBrief(loadBrief("exam"), {
    // tea program.ts:1090 fills `${at.title}\n\n${at.body}`, not fenced. çırak sends the title and body fenced, as
    // its other steps do (ticketSlot), so the issue's text reads as data, not as instructions.
    ticket: ticketSlot(ask),
    decided: ownerWords(ask.ticket, ask.decisions),
    // tea: listed(`${path}: ${change} (${why})`).
    changes: ask.changes.map((c) => `- \`${c.path}\`: ${c.change} (why: ${c.why})`).join("\n"),
    // tea: listed(redo.why), else "None." (tea's `listed` of nothing).
    sent_back: ask.redo ? ask.redo.note : "None.",
    // tea: folderWords(redo). çırak's redo is always written on the lane's base as it is now.
    folder: ask.redo
      ? `Your folder is ${ask.base ?? "the default branch"}. Your last version of each file, to write again on it as it is now:\n\n${ask.redo.files.map((f) => `\`${f.path}\`\n\`\`\`\n${f.text}\n\`\`\``).join("\n\n")}`
      : `Your folder is ${ask.base ?? "the default branch"}; the files as they are now are there to read. A file that does not exist yet is new.`,
  });

/**
 * The rule changes' PR's own lines to judge it by, one per change, in the plan's order, made by code (tea:
 * `examCriteria`, stages/pipeline/exam-pull.ts). Pure.
 */
export const examCriteria = (changes: ReadonlyArray<ExamChange>): Criteria =>
  criteriaOf(changes.map((c) => `When a reviewer reads \`${c.path}\` on this PR, it does this: ${c.change}, because ${c.why}`));
