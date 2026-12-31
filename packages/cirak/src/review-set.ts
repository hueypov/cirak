/**
 * Tests how the reviewer sorts a finding: `pnpm --filter @hueypov/cirak review-set`, run by hand after the review brief
 * or the reviewer's model changes. It gives each case of `review-set.json`, a finding from a past review of this repo, to
 * the review step's model with the brief as it is now, and compares the answer with the recorded one. It does not test
 * whether the reviewer finds the problem in the first place. No lane step, check or merge calls it (issue #95).
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeRuntime } from "@effect/platform-node";
import { Console, Effect, Option, Schema } from "effect";
import { accountOf, type Config, load } from "./config.ts";
import { criteriaOf } from "./criteria.ts";
import { failureLine } from "./failure.ts";
import { layer as leanLayer, Lean } from "./lean.ts";
import { reviewPrompt } from "./review.ts";
import { kindOf, rubricFor } from "./rubric.ts";

/** The three kinds that block (briefs/review.md), and advice. */
const KINDS = ["line", "run", "work"] as const;
const Answer = Schema.Literals([...KINDS, "advice"]);
export type SetAnswer = typeof Answer.Type;

const Case = Schema.Struct({
  id: Schema.NonEmptyString,
  /** The issue whose review raised it: 74, 75 or 82. */
  issue: Schema.Int,
  /** The fault, what shows it and what it wants, without words that give the answer away. */
  finding: Schema.NonEmptyString,
  /** The done-when lines needed to judge it. */
  lines: Schema.NonEmptyArray(Schema.NonEmptyString),
  file: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  answer: Answer,
  reason: Schema.NonEmptyString,
  /** The date the owner confirmed the answer, or null. */
  confirmed: Schema.NullOr(Schema.String.pipe(Schema.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/, { message: "must be a date, such as 2027-01-31, or null" })))),
});
export type ReviewCase = Omit<typeof Case.Type, "lines"> & { readonly lines: ReadonlyArray<string> };

export type CaseResult = {
  readonly case: ReviewCase;
  /** Null when the run gave no answer. */
  readonly given: SetAnswer | null;
  /** Why there is no answer, else null. */
  readonly why: string | null;
  /** Null when the run reported no cost. */
  readonly usd: number | null;
};

const decodeSet = Schema.decodeUnknownSync(Schema.NonEmptyArray(Case), { onExcessProperty: "error" });

/** The cases in packages/cirak/review-set.json. Throws when the file does not fit. */
export const readSet = (): ReadonlyArray<ReviewCase> =>
  decodeSet(JSON.parse(readFileSync(new URL("../review-set.json", import.meta.url), "utf8")));

const Form = Schema.Struct({ blocking: Schema.Boolean, breaks: Schema.NullOr(Schema.Literals(KINDS)) });
const decodeForm = Schema.decodeUnknownOption(Form);

const form = {
  type: "object",
  properties: { blocking: { type: "boolean" }, breaks: { anyOf: [{ type: "string", enum: [...KINDS] }, { type: "null" }] } },
  required: ["blocking", "breaks"],
  additionalProperties: false,
} as const;

/** The real review prompt with the case in it, then what this run does instead of a whole review. Pure. */
const promptOf = (c: ReviewCase): string => {
  const kind = kindOf(c.file);
  const review = reviewPrompt({
    issue: { number: c.issue, title: "One finding from a past review", body: "Its done-when lines are under The criteria." },
    change: "a past change",
    head: "the commit the finding is about",
    criteria: criteriaOf(c.lines),
    plan: "Not shown in this run.",
    deviations: [],
    decisions: [],
    checks: [],
    files: [{ path: c.file, added: 0, removed: 0, kind }],
    diff: c.code,
    rules: [],
    rubrics: [rubricFor(kind, () => null)],
    noise: [],
  });
  return `${review}

# This run only sorts one finding

This section wins over everything above that it differs from. You do not review the change. Another reviewer already found the point below. Take it as true, and say which kind it is by the rules above. There is no working folder and there are no tools: under The diff is the code the finding is about, as numbered lines of the files at that commit.

The finding, about ${c.file}:

${c.finding}

Answer only \`blocking\` and \`breaks\` for this finding, as The form explains them. Give no rows and no other findings.`;
};

const askOne = (c: ReviewCase, config: Pick<Config, "agents" | "accounts">): Effect.Effect<CaseResult, never, Lean> =>
  // A new empty folder: the repo holds the recorded answers and the later fixes.
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "cirak-review-set-"))),
    (cwd) =>
      Effect.gen(function* () {
        const lean = yield* Lean;
        const { model, effort, budget } = config.agents.review;
        // No backup model: it would score a different reviewer.
        const ran = yield* lean
          .run({ cwd, model, account: accountOf(model, config.accounts), effort, budget, tools: [], prompt: promptOf(c), form, resume: null })
          .pipe(Effect.result);
        if (ran._tag === "Failure") return { case: c, given: null, why: ran.failure.why, usd: ran.failure.usd };
        const { usd } = ran.success;
        const read = Option.getOrNull(decodeForm(ran.success.form));
        if (read === null) return { case: c, given: null, why: "its answer did not fit the form", usd };
        // As the lane reads a finding (review.ts `blocks`): one that blocks but names no kind is advice.
        return { case: c, given: read.blocking && read.breaks !== null ? read.breaks : "advice", why: null, usd };
      }),
    (cwd) => Effect.sync(() => rmSync(cwd, { recursive: true, force: true })),
  );

/** Asks the review step's model about each case, one run per case. Results are in the order of the cases. */
export const runSet = (
  cases: ReadonlyArray<ReviewCase>,
  config: Pick<Config, "agents" | "accounts">,
): Effect.Effect<ReadonlyArray<CaseResult>, never, Lean> => Effect.forEach(cases, (c) => askOne(c, config), { concurrency: 4 });

const costOf = (results: ReadonlyArray<CaseResult>): string => {
  const known = results.flatMap((r) => (r.usd === null ? [] : [r.usd]));
  const unknown = results.length - known.length;
  if (known.length === 0) return `not known (${unknown} of ${results.length} runs reported none)`;
  const sum = `$${known.reduce((a, b) => a + b, 0).toFixed(2)}`;
  return unknown === 0 ? sum : `${sum}, without ${unknown} of ${results.length} runs that reported none`;
};

/** What the command prints. Pure. */
export const reportOf = (results: ReadonlyArray<CaseResult>, config: Pick<Config, "agents">): string => {
  const { model, effort } = config.agents.review;
  const wrong = results.filter((r) => r.given !== null && r.given !== r.case.answer);
  const missed = wrong.filter((r) => r.given === "advice");
  const raised = wrong.filter((r) => r.case.answer === "advice");
  const otherKind = wrong.filter((r) => r.given !== "advice" && r.case.answer !== "advice");
  const unanswered = results.filter((r) => r.given === null);
  const group = (title: string, of: ReadonlyArray<CaseResult>) => [
    `${title}: ${of.length}`,
    ...of.map((r) => `  ${r.case.id}: expected ${r.case.answer}, ${r.given === null ? `got no answer. ${r.why}` : `got ${r.given}. ${r.case.reason}`}`),
  ];
  return [
    `Reviewer: ${model}, effort ${effort ?? "the model's own"}`,
    `${results.filter((r) => r.given === r.case.answer).length} of ${results.length} right`,
    ...group("Real problem marked as advice (the worse mistake)", missed),
    ...group("Advice marked as a real problem", raised),
    ...group("Real problem, wrong kind", otherKind),
    ...group("Not answered", unanswered),
    `Cost: ${costOf(results)}`,
    `Answers the owner has not confirmed: ${results.filter((r) => r.case.confirmed === null).length}`,
  ].join("\n");
};

if (import.meta.main)
  Effect.gen(function* () {
    const { cases, config } = yield* Effect.try({
      try: () => ({ cases: readSet(), config: load(join(import.meta.dirname, "../../..")) }),
      catch: (e) => (e instanceof Error ? e : new Error(String(e))),
    });
    const results = yield* runSet(cases, config);
    yield* Console.log(reportOf(results, config));
    // A wrong answer is a result. Only a case with no answer is a failure.
    if (results.some((r) => r.given === null)) process.exitCode = 1;
  }).pipe(
    Effect.catchCause((cause) => Console.error(failureLine(cause)).pipe(Effect.andThen(Effect.sync(() => (process.exitCode = 1))))),
    Effect.provide(leanLayer),
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
