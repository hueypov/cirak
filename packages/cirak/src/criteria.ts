/**
 * A lane's done-when lines, each under an id it keeps for life (`c3`) and a version that goes up when its words change
 * (`c3 v2`). Review grades each id at its current version, and merge needs a pass for every one (see ready.ts).
 */
import { Schema } from "effect";

export const CriterionId = Schema.String.pipe(Schema.check(Schema.isPattern(/^c[1-9][0-9]*$/)));

export const Criterion = Schema.Struct({
  id: CriterionId,
  version: Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))),
  text: Schema.NonEmptyString,
});
export type Criterion = typeof Criterion.Type;
export type Criteria = ReadonlyArray<Criterion>;

/** Triage's lines, as the lane's first criteria: `c1 v1`, `c2 v1`, … Pure. */
export const criteriaOf = (lines: ReadonlyArray<string>): Criteria => lines.map((text, i) => ({ id: `c${i + 1}`, version: 1, text }));

/** How a criterion is written where people and agents read it: `` `c3 v2` its words ``. Pure. */
export const markOf = (c: Criterion): string => `\`${c.id} v${c.version}\` ${c.text}`;

/** The criteria as a Markdown list. Pure. */
export const listOf = (criteria: Criteria): string => criteria.map((c) => `- ${markOf(c)}`).join("\n");

/** A criterion as one review judged it. */
export type Judged = { readonly id: string; readonly version: number };

/**
 * The planner's list, read against the lane's: same id and words keeps it; same id, new words is its next version; no
 * id is a new criterion with the next free id; an id left out is dropped. Only the owner's note may change the list:
 * without one, any change is refused. Pure.
 */
export const revise = (
  now: Criteria,
  given: ReadonlyArray<{ readonly id: string | null; readonly text: string }>,
  ownerAsked: boolean,
): { readonly criteria: Criteria } | { readonly refused: string } => {
  const byId = new Map(now.map((c) => [c.id, c]));
  let next = Math.max(0, ...now.map((c) => Number(c.id.slice(1))));
  const seen = new Set<string>();
  const out: Array<Criterion> = [];
  for (const line of given) {
    const text = line.text.trim();
    if (!text) return { refused: "a done-when line is empty" };
    if (line.id === null) {
      out.push({ id: `c${++next}`, version: 1, text });
      continue;
    }
    const old = byId.get(line.id);
    if (!old) return { refused: `${line.id} is not one of the done-when ids; give a new line a null id` };
    if (seen.has(line.id)) return { refused: `${line.id} is in the list twice` };
    seen.add(line.id);
    out.push(old.text === text ? old : { ...old, version: old.version + 1, text });
  }
  if (out.length === 0) return { refused: "the done-when list is empty" };
  const changed = out.length !== now.length || out.some((c, i) => c !== now[i]);
  if (changed && !ownerAsked)
    return { refused: "keep the done-when lines exactly as given: only the owner's note can change them" };
  return { criteria: changed ? out : now };
};
