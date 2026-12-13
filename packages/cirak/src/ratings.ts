/**
 * The owner's word on review findings: "fix" (it was right to block) or "noise" (it was not). Counted per rubric rule,
 * per repo. A rule with more noise than fix, and at least two noise, stops blocking: its findings become advice. Only
 * the owner rates; an agent never does.
 */
import { Schema } from "effect";

export const RatingWord = Schema.Literals(["fix", "noise"]);
export type RatingWord = typeof RatingWord.Type;

/** One rating, kept on `ratings/<owner>/<repo>`. `at`: the review's event number on its lane; `finding`: from 1. */
export const Rating = Schema.Struct({
  issue: Schema.Int,
  at: Schema.Int,
  finding: Schema.Int,
  rule: Schema.NonEmptyString,
  as: RatingWord,
});
export type Rating = typeof Rating.Type;

export type Tally = { readonly fix: number; readonly noise: number };
export type Mode = "block" | "advise";

/** Each rule's count. A finding rated twice counts once, as its last rating. Pure. */
export const talliesOf = (ratings: ReadonlyArray<Rating>): ReadonlyMap<string, Tally> => {
  const last = new Map<string, Rating>();
  for (const r of ratings) last.set(`${r.issue}/${r.at}/${r.finding}`, r);
  const tallies = new Map<string, Tally>();
  for (const r of last.values()) {
    const t = tallies.get(r.rule) ?? { fix: 0, noise: 0 };
    tallies.set(r.rule, r.as === "fix" ? { ...t, fix: t.fix + 1 } : { ...t, noise: t.noise + 1 });
  }
  return tallies;
};

/** Whether a rule may block a review. Pure. */
export const modeOf = (t: Tally): Mode => (t.noise > t.fix && t.noise >= 2 ? "advise" : "block");

/** The rules whose findings only advise. Pure. */
export const adviseOf = (ratings: ReadonlyArray<Rating>): ReadonlySet<string> =>
  new Set([...talliesOf(ratings)].filter(([, t]) => modeOf(t) === "advise").map(([rule]) => rule));
