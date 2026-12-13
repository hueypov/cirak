/**
 * Triage and plan, run lean: code reads the issue, the repo's rules and its file list at the default branch's tip,
 * and one read-only session answers a form. Neither step changes anything.
 */
import { spawnSync } from "node:child_process";
import { Schema } from "effect";
import type { Event } from "./lane.ts";
import { fetchBase } from "./local.ts";
import { fenced, RULE_FILES } from "./review.ts";

export type IntakePack = {
  readonly issue: { readonly number: number; readonly title: string; readonly body: string };
  readonly rules: ReadonlyArray<{ readonly file: string; readonly text: string }>;
  /** Every tracked path at the default branch's tip, up to `MAX_PATHS`. */
  readonly paths: ReadonlyArray<string>;
  readonly morePaths: number;
};

export const MAX_PATHS = 1500;

const git = (root: string, ...args: ReadonlyArray<string>) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

/** Reads the pack from the project's git at the default branch's tip. Throws if git cannot. */
export const packIntake = (root: string, issue: IntakePack["issue"]): IntakePack => {
  const base = fetchBase(root);
  const listed = git(root, "ls-tree", "-r", "--name-only", base);
  if (listed.status !== 0) throw new Error(`git ls-tree failed: ${listed.stderr.trim()}`);
  const all = listed.stdout.split("\n").filter(Boolean);
  const rules = RULE_FILES.flatMap((file) => {
    const shown = git(root, "show", `${base}:${file}`);
    return shown.status === 0 && shown.stdout.trim() ? [{ file, text: shown.stdout }] : [];
  });
  return { issue, rules, paths: all.slice(0, MAX_PATHS), morePaths: Math.max(0, all.length - MAX_PATHS) };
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

/** What the triager is sent. Pure. */
export const triagePrompt = (pack: IntakePack): string =>
  [
    `You triage one issue. ${READ_ONLY} Read just enough code to judge it.`,
    `Decide if it is real, clear, and one pull request's worth of work. If yes, write 1–6 "done when" lines a reviewer can check against a diff. If it is a duplicate, already done, or not something to build, say why in one line.`,
    context(pack),
    `Answer with the form: actionable, then doneWhen (empty when not actionable) and reason (null when actionable).`,
  ].join("\n\n");

/** What the planner is sent. Pure. */
export const planPrompt = (pack: IntakePack, doneWhen: ReadonlyArray<string>, note: string | null): string =>
  [
    `You plan one pull request. ${READ_ONLY} Read the code the change touches, and the decisions and glossary the rules point at, before you plan.`,
    `Write a plan of at most 40 lines of Markdown: the files to change and how, the tests to add or change, and the risks. Keep to what "done when" needs; nothing more.`,
    `## Done when\n\n${doneWhen.map((d) => `- ${d}`).join("\n")}`,
    note ? `## The owner asked for changes to the last plan\n\n${fenced(note)}` : "",
    context(pack),
    `Answer with the form: the plan, as Markdown.`,
  ]
    .filter(Boolean)
    .join("\n\n");

export const triageForm = {
  type: "object",
  properties: {
    actionable: { type: "boolean" },
    doneWhen: { type: "array", items: { type: "string" } },
    reason: { type: ["string", "null"] },
  },
  required: ["actionable", "doneWhen", "reason"],
  additionalProperties: false,
} as const;

export const planForm = {
  type: "object",
  properties: { plan: { type: "string" } },
  required: ["plan"],
  additionalProperties: false,
} as const;

const Triage = Schema.Struct({ actionable: Schema.Boolean, doneWhen: Schema.Array(Schema.String), reason: Schema.NullOr(Schema.String) });
const Plan = Schema.Struct({ plan: Schema.String });
const decodeTriage = Schema.decodeUnknownSync(Triage);
const decodePlan = Schema.decodeUnknownSync(Plan);

type Answer = { readonly event: Event } | { readonly refused: string };

const doesNotFit = (e: unknown): Answer => ({ refused: `the form does not fit: ${e instanceof Error ? e.message : String(e)}` });

/** The lane's event for a triage form, or why it is refused. Pure. */
export const eventOfTriage = (form: unknown): Answer => {
  let read: typeof Triage.Type;
  try {
    read = decodeTriage(form);
  } catch (e) {
    return doesNotFit(e);
  }
  const lines = read.doneWhen.map((d) => d.trim()).filter(Boolean);
  if (read.actionable) {
    if (lines.length === 0) return { refused: "an actionable issue needs at least one done-when line" };
    if (lines.length > 6) return { refused: `give at most 6 done-when lines, not ${lines.length}` };
    return { event: { _tag: "Triaged", doneWhen: [lines[0]!, ...lines.slice(1)] } };
  }
  const reason = read.reason?.trim();
  return reason ? { event: { _tag: "NotActionable", reason } } : { refused: "say in one line why it is not actionable" };
};

/** The lane's event for a plan form, or why it is refused. Pure. */
export const eventOfPlan = (form: unknown): Answer => {
  let read: typeof Plan.Type;
  try {
    read = decodePlan(form);
  } catch (e) {
    return doesNotFit(e);
  }
  const plan = read.plan.trim();
  if (!plan) return { refused: "the plan is empty" };
  const lines = plan.split("\n").length;
  return lines > 60 ? { refused: `keep the plan to 40 lines; this one has ${lines}` } : { event: { _tag: "Planned", plan } };
};
