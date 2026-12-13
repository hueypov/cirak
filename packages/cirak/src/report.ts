/**
 * What a builder or fixer hands back with its commits: what changed, and where it left the plan. Code reads it from a
 * JSON file the agent writes, and puts the deviations in front of the owner (the PR body) and the reviewer.
 */
import { Schema } from "effect";

export type Report = { readonly summary: string; readonly deviations: ReadonlyArray<string> };

const Form = Schema.Struct({ summary: Schema.String, deviations: Schema.Array(Schema.String) });
const decode = Schema.decodeUnknownSync(Form);

/** The shape the briefs ask for, said once. */
export const REPORT_SHAPE = `{"summary": "3–8 lines on what changed and why", "deviations": ["each thing you did that the plan did not say, and why"]}`;

/** Reads a report file's text, or why it is refused. Pure. */
export const reportOf = (text: string): { readonly report: Report } | { readonly refused: string } => {
  let read: typeof Form.Type;
  try {
    read = decode(JSON.parse(text));
  } catch (e) {
    return { refused: `the report is not ${REPORT_SHAPE}: ${e instanceof Error ? e.message : String(e)}` };
  }
  const summary = read.summary.trim();
  if (!summary) return { refused: "the report's summary is empty" };
  return { report: { summary, deviations: read.deviations.map((d) => d.trim()).filter(Boolean) } };
};

/** The deviations as Markdown, for the PR body and the review. Pure. */
export const deviationsText = (deviations: ReadonlyArray<string>): string =>
  deviations.length ? deviations.map((d) => `- ${d}`).join("\n") : "Followed the plan.";

/** The PR's body: the summary, where it left the plan, mutants no test caught (advice), and the line that closes the issue. Pure. */
export const prBodyOf = (report: Report, issue: number, mutants: ReadonlyArray<string> = []): string =>
  `${report.summary}\n\n## Where this left the plan\n\n${deviationsText(report.deviations)}\n\n${
    mutants.length ? `## Mutants no test caught (advice)\n\n${mutants.map((m) => `- ${m}`).join("\n")}\n\n` : ""
  }Closes #${issue}\n`;
