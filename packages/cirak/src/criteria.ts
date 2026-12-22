/**
 * A lane's done-when lines, each under an id it keeps for life (`c3`) and a version that goes up when its words change
 * (`c3 v2`). Review grades each id at its current version, and merge needs a pass for every one (see ready.ts).
 *
 * A review adds no line (ADR 0003). Before issue #93 it did, as in tea's criteria book (criteria/book.ts): a problem no
 * line covered became a line of its own, `by: "review"`, under the next id. Lanes from then keep those lines, and each
 * blocks the merge like any other line until a later review passes it.
 */
import { Schema } from "effect";

export const CriterionId = Schema.String.pipe(Schema.check(Schema.isPattern(/^c[1-9][0-9]*$/)));

/** Who made a criterion: the plan (triage's lines), the owner (a plan note), or, on lanes from before issue #93, a review that found a problem no line covered. */
export const By = Schema.Literals(["plan", "owner", "review"]);
export type By = typeof By.Type;

export const Criterion = Schema.Struct({
  id: CriterionId,
  version: Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))),
  text: Schema.NonEmptyString,
  /** Missing means the plan. */
  by: Schema.optionalKey(By),
});
export type Criterion = typeof Criterion.Type;
export type Criteria = ReadonlyArray<Criterion>;

/** Triage's lines, as the lane's first criteria: `c1 v1`, `c2 v1`, … Pure. */
export const criteriaOf = (lines: ReadonlyArray<string>): Criteria => lines.map((text, i) => ({ id: `c${i + 1}`, version: 1, text }));

/** How a criterion is written where people and agents read it: `` `c3 v2` its words ``, and who added it if a review did. Pure. */
export const markOf = (c: Criterion): string => `\`${c.id} v${c.version}\` ${c.text}${c.by === "review" ? " (added by a review)" : ""}`;

/** Words as they are compared: runs of space as one, and no full stop at the end (tea: criteria/mark.ts). Pure. */
export const wordsOf = (text: string): string => text.replace(/\s+/g, " ").trim().replace(/\.$/, "");

/** The first id past this list, never below the next id from earlier lists. Pure. */
export const nextOf = (criteria: Criteria, next = 1): number =>
  criteria.reduce((n, c) => Math.max(n, Number(c.id.slice(1)) + 1), next);

/**
 * What a review from before issue #93 found that no criterion covers, each as what has to be true, added as criteria of
 * their own (tea's `withRound`). Only old events carry these. One a review already added in the same words is not added twice: its row decides it. Pure.
 */
export const withFound = (criteria: Criteria, found: ReadonlyArray<string>, next = nextOf(criteria)): Criteria => {
  const out = [...criteria];
  for (const text of found) {
    const words = wordsOf(text);
    if (!words || out.some((c) => c.by === "review" && wordsOf(c.text) === words)) continue;
    out.push({ id: `c${next++}`, version: 1, text: words, by: "review" });
  }
  return out;
};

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
  next = nextOf(now),
): { readonly criteria: Criteria } | { readonly refused: string } => {
  const byId = new Map(now.map((c) => [c.id, c]));
  const seen = new Set<string>();
  const out: Array<Criterion> = [];
  for (const line of given) {
    const text = line.text.trim();
    if (!text) return { refused: "a done-when line is empty" };
    if (line.id === null) {
      out.push({ id: `c${next++}`, version: 1, text, by: "owner" });
      continue;
    }
    const old = byId.get(line.id);
    if (!old) return { refused: `${line.id} is not one of the done-when ids; give a new line a null id` };
    if (seen.has(line.id)) return { refused: `${line.id} is in the list twice` };
    seen.add(line.id);
    out.push(old.text === text ? old : { ...old, version: old.version + 1, text, by: "owner" });
  }
  if (out.length === 0) return { refused: "the done-when list is empty" };
  const changed = out.length !== now.length || out.some((c, i) => c !== now[i]);
  if (changed && !ownerAsked)
    return { refused: "keep the done-when lines exactly as given: only the owner's note can change them" };
  return { criteria: changed ? out : now };
};
