/**
 * What a builder or fixer hands back with its commits: what changed, and where it left the plan. Code reads it from a
 * JSON file the agent writes, and puts the deviations and notes in front of the owner (the PR body) and the reviewer.
 */
import { Schema } from "effect";

/**
 * `deviations`: only what the builder wrote under `deviations`. These alone declare a change to the tests written
 * first (the exam guard, tests.ts silentTestChanges). `notes`: tea's `left`, `disputed` and `gaps`, labelled. They reach
 * the reviewer and the PR body too, but a test path named in them does not get a changed test past the guard.
 */
export type Report = { readonly summary: string; readonly deviations: ReadonlyArray<string>; readonly notes: ReadonlyArray<string> };

// `ran`, `left`, `disputed` and `gaps` are tea's build fields (briefs/build.md, issue #28 c4). Each may be left out, so a
// report from before them still fits.
const Lines = Schema.optionalKey(Schema.Array(Schema.String));
const Form = Schema.Struct({ summary: Schema.String, deviations: Schema.Array(Schema.String), ran: Lines, left: Lines, disputed: Lines, gaps: Lines });
const decode = Schema.decodeUnknownSync(Form);

/** The shape the briefs ask for, said once. */
export const REPORT_SHAPE = `{"summary": "3–8 lines on what changed and why", "deviations": ["each thing you did that the plan did not say, and why"], "ran": ["each check you ran at the end, as the command, and whether it passed"], "left": ["what you could not do, and why"], "disputed": ["each open item you found does not hold, with what you ran to see that"], "gaps": ["what the brief or the repo's notes left unclear, and what you did"]}`;

const trimmed = (lines: ReadonlyArray<string> | undefined) => (lines ?? []).map((l) => l.trim()).filter(Boolean);

/**
 * tea's `left`, `disputed` and `gaps` each say where the work did not go as the plan said, so they become notes,
 * labelled, and reach the reviewer and the PR body. They stay out of `deviations`, so they never declare a test change.
 * `ran` joins the summary: code runs the checks again itself, so it is what the builder saw, not the verdict.
 */
const notesOf = (read: typeof Form.Type): ReadonlyArray<string> => [
  ...trimmed(read.left).map((l) => `Left undone: ${l}`),
  ...trimmed(read.disputed).map((d) => `Disputed: ${d}`),
  ...trimmed(read.gaps).map((g) => `Unclear in the brief or notes: ${g}`),
];

/** Reads a report file's text, or why it is refused. Pure. */
export const reportOf = (text: string): { readonly report: Report } | { readonly refused: string } => {
  let read: typeof Form.Type;
  try {
    read = decode(JSON.parse(text));
  } catch (e) {
    return { refused: `the report is not ${REPORT_SHAPE}: ${e instanceof Error ? e.message : String(e)}` };
  }
  const said = read.summary.trim();
  if (!said) return { refused: "the report's summary is empty" };
  const ran = trimmed(read.ran);
  const summary = ran.length ? `${said}\n\nChecks the builder ran:\n${ran.map((r) => `- ${r}`).join("\n")}` : said;
  return { report: { summary, deviations: trimmed(read.deviations), notes: notesOf(read) } };
};

/** The deviations as Markdown, for the PR body and the review. Pure. */
export const deviationsText = (deviations: ReadonlyArray<string>): string =>
  deviations.length ? deviations.map((d) => `- ${d}`).join("\n") : "Followed the plan.";

/** The PR's body: the summary, where it left the plan (deviations, then notes), and the line that closes the issue. Pure. */
export const prBodyOf = (report: Report, issue: number): string =>
  `${report.summary}\n\n## Where this left the plan\n\n${deviationsText([...report.deviations, ...report.notes])}\n\nCloses #${issue}\n`;
