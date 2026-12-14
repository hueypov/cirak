/**
 * What a plan gives its writers and builders to start from, beside its checks (tea: plan.ts `Pointer` and `Job`).
 * Added to çırak's plan form for #28, because tea's briefs ask for them.
 */

import { Schema } from "effect";

const Text = Schema.NonEmptyString;

/** A file, a function or a test a builder may start from, and why. Not binding (tea: plan.ts `Pointer`). */
export const Pointer = Schema.Struct({ at: Text, why: Text });
export type Pointer = typeof Pointer.Type;

/**
 * The whole job a user would try first, on a realistic fixture (tea: plan.ts `Job`). `title`: the task it opens, or
 * "The whole plan". çırak keeps no `check` or `serves`: its plan has no stories, and the job is read, not run.
 */
export const Job = Schema.Struct({ title: Text, when: Text, result: Text, fixture: Text });
export type Job = typeof Job.Type;

/** A list of lines, or "None." (tea: briefs.ts `listed`). */
const listedOr = (lines: ReadonlyArray<string>): string => (lines.length ? lines.map((l) => `- ${l}`).join("\n") : "None.");

/** The `pointers` slot: one line each, "at: why" (tea program.ts:667, `listed(pointers.map(...))`). Pure. */
export const pointersWords = (pointers: ReadonlyArray<Pointer>): string => listedOr(pointers.map((p) => `${p.at}: ${p.why}`));

/** The `jobs` slot: one line each, "title: When when, result (Fixture: fixture)" (tea: found.ts `jobsList`). Pure. */
export const jobsWords = (jobs: ReadonlyArray<Job>): string =>
  listedOr(jobs.map((j) => `${j.title}: When ${j.when}, ${j.result} (Fixture: ${j.fixture})`));
