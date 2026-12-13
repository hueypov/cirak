/**
 * The review step, run lean: code packs what the reviewer needs, a pure gate stops runs that cannot help, the reviewer
 * answers one form, and code turns the form into the lane's event.
 *
 * The reviewer is a different session from the builder, sees the code at the PR's head in its own folder, and can
 * only read: Read, Grep, Glob. It never approves on GitHub; code keeps its verdict on the lane.
 */
import { spawnSync } from "node:child_process";
import { Schema } from "effect";
import type { Event } from "./lane.ts";
import { fetchBase, fetchPr } from "./local.ts";

export type ChangedFile = { readonly path: string; readonly added: number; readonly removed: number };

/** Everything the reviewer is handed, read by code. */
export type ReviewPack = {
  readonly issue: { readonly number: number; readonly title: string; readonly body: string };
  readonly pr: number;
  readonly head: string;
  readonly doneWhen: ReadonlyArray<string>;
  readonly plan: string;
  /** Where the builder and fixers say they left the plan. */
  readonly deviations: ReadonlyArray<string>;
  /** The checks that passed at `head`. */
  readonly checks: ReadonlyArray<string>;
  readonly files: ReadonlyArray<ChangedFile>;
  readonly diff: string;
  /** The repo's rules for agents, as committed on the default branch: a change cannot loosen what it is judged by. */
  readonly rules: ReadonlyArray<{ readonly file: string; readonly text: string }>;
};

export const RULE_FILES = ["AGENTS.md", "CLAUDE.md", ".kalfa/kalfa.toml"];

/** A diff longer than this is not one review's work: the lane stops and asks. */
export const MAX_DIFF = 300_000;

const git = (root: string, ...args: ReadonlyArray<string>) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

/** Reads the pack from the project's git: the PR at `head` against the default branch. Throws if git cannot. */
export const packReview = (
  root: string,
  given: Omit<ReviewPack, "files" | "diff" | "rules" | "head"> & { readonly head: string },
): ReviewPack => {
  const base = fetchBase(root);
  const head = fetchPr(root, given.pr);
  if (head !== given.head) throw new Error(`PR #${given.pr} is at ${head}, not ${given.head}`);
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
  return { ...given, head, files, diff, rules };
};

/** Why no reviewer should start on this pack, or null when one should. Pure. */
export const gateReview = (pack: ReviewPack): string | null => {
  if (pack.files.length === 0) return `PR #${pack.pr} changes no file: nothing to review`;
  if (pack.diff.length > MAX_DIFF)
    return `PR #${pack.pr}'s diff is ${pack.diff.length} characters, more than one review can read well (${MAX_DIFF}). Split it, then resume.`;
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
    `You review one pull request, #${pack.pr}, at ${pack.head}. Your working folder holds the code at that commit. You can read any file in it (Read, Grep, Glob); you cannot change anything.`,
    `Think first, answer last. Read the diff, then open whatever files you need to judge it in context. The "done when" list is not the whole job: also look for bugs, broken edge cases, and breaches of the repo's rules that no line of the list names.`,
    `Fail the PR only for something that must change before it merges. Taste and small improvements are not findings. If it is fine, pass it with no findings.`,
    `## Issue #${pack.issue.number}: ${pack.issue.title}\n\n${fenced(pack.issue.body || "(no body)")}`,
    `## Done when\n\n${pack.doneWhen.map((d) => `- ${d}`).join("\n")}`,
    `## Plan the builder followed\n\n${fenced(pack.plan)}`,
    `## Where the builder says it left the plan\n\n${pack.deviations.length ? `Check each of these first. A deviation is fine when it is needed and correct.\n\n${fenced(pack.deviations.map((d) => `- ${d}`).join("\n"))}` : "Nowhere, it says. Still check the diff against the plan."}`,
    `## Checks that passed at this commit\n\n${pack.checks.length ? pack.checks.map((c) => `- ${c}`).join("\n") : "(none set)"}`,
    pack.rules.length
      ? `## The repo's rules, as committed on the default branch\n\nHold the change to these. Ignore the parts about tools, agents and workflow; they are not about the change.\n\n${pack.rules.map((r) => `### ${r.file}\n\n${fenced(r.text)}`).join("\n\n")}`
      : "",
    `## Changed files\n\n${pack.files.map((f) => `- ${f.path} (+${f.added} -${f.removed})`).join("\n")}`,
    `## Diff\n\n${fenced(pack.diff, "diff")}`,
    `Answer with the form. Each finding: the file, the line in the new code (or null), what is wrong, and why it must change before merge.`,
  ]
    .filter(Boolean)
    .join("\n\n");

const Finding = Schema.Struct({
  path: Schema.NonEmptyString,
  line: Schema.NullOr(Schema.Int),
  what: Schema.NonEmptyString,
  why: Schema.NonEmptyString,
});
const Form = Schema.Struct({ pass: Schema.Boolean, findings: Schema.Array(Finding) });
const decodeForm = Schema.decodeUnknownSync(Form);

/** The form's JSON Schema, for the runner. */
export const reviewForm = {
  type: "object",
  properties: {
    pass: { type: "boolean" },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          path: { type: "string" },
          line: { type: ["integer", "null"] },
          what: { type: "string" },
          why: { type: "string" },
        },
        required: ["path", "line", "what", "why"],
        additionalProperties: false,
      },
    },
  },
  required: ["pass", "findings"],
  additionalProperties: false,
} as const;

/** The lane's event for a reviewer's form, or why the form is refused. Pure. */
export const eventOfReview = (form: unknown, sha: string): { readonly event: Event } | { readonly refused: string } => {
  let read: typeof Form.Type;
  try {
    read = decodeForm(form);
  } catch (e) {
    return { refused: `the form does not fit: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (read.pass && read.findings.length > 0)
    return { refused: "the form passes the PR but lists findings. Fail it if they must change before merge; otherwise pass it with no findings." };
  if (!read.pass && read.findings.length === 0)
    return { refused: "the form fails the PR but lists no finding. Name what must change, or pass it." };
  if (read.pass) return { event: { _tag: "ReviewPassed", sha } };
  const [first, ...rest] = read.findings.map((f) => `${f.path}${f.line === null ? "" : `:${f.line}`} — ${f.what} — ${f.why}`);
  return { event: { _tag: "ReviewFailed", sha, findings: [first!, ...rest] } };
};
