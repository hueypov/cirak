/**
 * The owner's word on review findings, as tea's Rate (rate.ts): "fix" (it was right) or "noise" (it was not), counted
 * per rubric check, per repo. Only the owner rates; an agent never does.
 *
 *   rated "fix"                  fix
 *   rated "noise"                noise
 *   never rated, change merged   noise: the owner saw it and did not say it was right
 *   never rated, still open      not counted yet
 *
 * A check's mode is "block" only with `enough` counted findings and no noise among them (tea, after Google's "no
 * effective false positives"); otherwise "advise". As in tea, the mode does not change what a review does: every open
 * finding blocks. It tells the owner which checks their rubric should keep (`cirak rules`).
 */
import { Schema } from "effect";
import type { Event } from "./lane.ts";
import { ruleOf } from "./rubric.ts";

export const RatingWord = Schema.Literals(["fix", "noise"]);
export type RatingWord = typeof RatingWord.Type;

/**
 * One rating, kept on `ratings/<owner>/<repo>`. `at`: the review's event number in the issue's whole history, closed
 * lanes too, so two lanes on one issue never share one; `finding`: from 1.
 */
export const Rating = Schema.Struct({
  issue: Schema.Int,
  at: Schema.Int,
  finding: Schema.Int,
  rule: Schema.NonEmptyString,
  as: RatingWord,
});
export type Rating = typeof Rating.Type;

/** A check's finding, as the count sees it: which one (`issue/at/finding`), and its check. */
export type Found = { readonly key: string; readonly rule: string };

export const keyOf = (r: { readonly issue: number; readonly at: number; readonly finding: number }) => `${r.issue}/${r.at}/${r.finding}`;

/** `open`: findings not counted yet. */
export type Tally = { readonly fix: number; readonly noise: number; readonly open: number };
export type Mode = "block" | "advise";

export const NONE: Tally = { fix: 0, noise: 0, open: 0 };

/** Counted ratings a check needs, with no noise, before it is worth blocking on. */
export const ENOUGH = 3;

/**
 * Each check's count: its findings, each by the owner's last rating, else noise once its lane merged, else open. A
 * rating of a finding the count was not given still counts. Pure.
 */
export const talliesOf = (found: ReadonlyArray<Found>, ratings: ReadonlyArray<Rating>, merged: ReadonlySet<string>): ReadonlyMap<string, Tally> => {
  const last = new Map<string, Rating>();
  for (const r of ratings) last.set(keyOf(r), r);
  const all = new Map<string, string>(found.map((f) => [f.key, f.rule]));
  for (const [key, r] of last) if (!all.has(key)) all.set(key, r.rule);
  const tallies = new Map<string, Tally>();
  for (const [key, rule] of all) {
    const t = tallies.get(rule) ?? NONE;
    const said = last.get(key)?.as ?? (merged.has(key.split("/")[0]!) ? "noise" : null);
    tallies.set(rule, said === null ? { ...t, open: t.open + 1 } : { ...t, [said]: t[said] + 1 });
  }
  return tallies;
};

/** The review findings under a rubric check in an issue's whole history, each by its key. Pure. */
export const foundOf = (issue: number, events: ReadonlyArray<Event>): ReadonlyArray<Found> =>
  events.flatMap((e, i) => {
    // A carried review keeps the original event's rating identity: do not count its copy again.
    if (e._tag === "ReviewPassed" && e.carried !== undefined) return [];
    const lines = e._tag === "ReviewFailed" ? [...e.findings, ...(e.advice ?? [])] : e._tag === "ReviewPassed" ? (e.advice ?? []) : [];
    return lines.flatMap((line, n) => {
      const rule = ruleOf(line);
      return rule === null ? [] : [{ key: keyOf({ issue, at: i + 1, finding: n + 1 }), rule }];
    });
  });

/** Whether a lane merged, for what its unrated findings count as. Pure. */
export const mergedOf = (events: ReadonlyArray<Event>): boolean => events.some((e) => e._tag === "Merged");

/** Whether a check has earned blocking: `enough` counted findings and no noise. Pure. */
export const modeOf = (t: Tally, enough = ENOUGH): Mode => (t.fix + t.noise >= enough && t.noise === 0 ? "block" : "advise");

/**
 * The texts of this issue's review points (findings then advice, numbered as `rate` numbers them) whose last rating is
 * noise. `events`: the current lane's; `before`: how many the issue's history holds before them (`Kept`, store.ts), so a
 * closed lane's rating never lands here. Pure.
 */
export const noiseOf = (issue: number, events: ReadonlyArray<Event>, ratings: ReadonlyArray<Rating>, before = 0): ReadonlyArray<string> => {
  const last = new Map<string, Rating>();
  for (const r of ratings) {
    if (r.issue !== issue) continue;
    last.set(keyOf(r), r);
  }
  const out: Array<string> = [];
  for (const r of last.values()) {
    if (r.as !== "noise") continue;
    const e = events[r.at - 1 - before];
    if (e === undefined) continue;
    const lines = e._tag === "ReviewFailed" ? [...e.findings, ...(e.advice ?? [])] : e._tag === "ReviewPassed" ? (e.advice ?? []) : [];
    const text = lines[r.finding - 1];
    if (text !== undefined) out.push(text);
  }
  return out;
};
