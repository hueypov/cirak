/**
 * A mutant, as the mutation step hands it on and the test writer's mutants job reads it (tea: stages/mutation/mutant.ts).
 * Pure, and imports nothing of çırak's, so the lane can name it.
 */
import { createHash } from "node:crypto";
import { Schema } from "effect";

/**
 * A mutant by where it is and what it does: `file:line:column:tag`, from 1. `tag`: 6 hex digits of its mutator and
 * replacement, so two mutants at one spot never share an id, and the same mutant gets the same id on every run.
 */
const ID = /^([^\r\n]+):([1-9][0-9]*):([1-9][0-9]*):[0-9a-f]{6}$/;
export const MutantId = Schema.String.pipe(Schema.check(Schema.isPattern(ID)));

export const idOf = (m: { readonly file: string; readonly line: number; readonly column: number; readonly mutator: string; readonly replacement: string }): string =>
  `${m.file}:${m.line}:${m.column}:${createHash("sha256").update(JSON.stringify([m.mutator, m.replacement])).digest("hex").slice(0, 6)}`;

/** The file and line a mutant's id names. Pure. */
export const placeIn = (id: string): { readonly file: string; readonly line: number } => {
  const [, file = "", line = "1"] = ID.exec(id) ?? [];
  return { file, line: Number(line) };
};

/** One mutant that survived: no test failed with it in, and the typecheck took it. */
export const Survived = Schema.Struct({
  mutant: MutantId,
  /** Stryker's name for the kind of change, such as `EqualityOperator`. */
  mutator: Schema.String,
  original: Schema.String,
  replacement: Schema.String,
});
export type Survived = typeof Survived.Type;

export const mutantText = (m: Survived): string => `${m.mutant} (${m.mutator}): \`${m.original}\` made \`${m.replacement}\``;

/** A mutant the writer says lives, and why. */
export const Lives = Schema.Struct({ mutant: MutantId, why: Schema.NonEmptyString });
export type Lives = typeof Lives.Type;

/** The rule a `noise` answer is rated under: the owner's "fix" says the writer was wrong to let it live. */
export const NOISE_RULE = "test_writer/noise";

