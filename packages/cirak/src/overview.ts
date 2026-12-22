/**
 * `cirak report`: every lane on the ledger at a glance, for the chat to sum up. Read from the events and spends, not
 * from folded lanes, since each repo folds with its own settings. Pure: the store hands it what it kept.
 */
import { type Event, isOwners } from "./lane.ts";
import { foundOf, mergedOf, modeOf, type Mode, NONE, type Rating, talliesOf } from "./ratings.ts";
import type { Spend } from "./store.ts";

export type LaneFacts = {
  readonly repo: string;
  readonly issue: number;
  readonly events: ReadonlyArray<Event>;
  readonly spends: ReadonlyArray<Spend>;
  /** When each event was kept, in milliseconds, in the order of `events`. */
  readonly at?: ReadonlyArray<number>;
};

/** Where a lane ended up, read from its last deciding event. */
export type Outcome = "merged" | "closed" | "parked" | "open";

const ROUND_STARTS: ReadonlySet<Event["_tag"]> = new Set(["ChecksFailed", "ReviewFailed", "MainConflicts", "CiFailed", "FilesPutBack"]);

const outcomeOf = (events: ReadonlyArray<Event>): Outcome => {
  const last = events.findLast((e) => e._tag === "Merged" || e._tag === "NotActionable" || e._tag === "Stuck" || e._tag === "Resumed");
  if (last?._tag === "Merged") return "merged";
  if (last?._tag === "NotActionable") return "closed";
  if (last?._tag === "Stuck" && events.at(-1)?._tag === "Stuck") return "parked";
  return "open";
};

const MINUTE = 60_000;

/**
 * The lane's minutes from its first event to its last. Time that ends in the owner's answer is waiting; the rest is
 * work. Both null when there are no times.
 */
const minutesOf = ({ events, at }: LaneFacts): { readonly workedMinutes: number | null; readonly waitedMinutes: number | null } => {
  if (!at?.length) return { workedMinutes: null, waitedMinutes: null };
  let worked = 0;
  let waited = 0;
  events.slice(0, at.length).forEach((event, i) => {
    if (i === 0) return;
    const spent = at[i]! - at[i - 1]!;
    if (isOwners(event)) waited += spent;
    else worked += spent;
  });
  return { workedMinutes: Math.round(worked / MINUTE), waitedMinutes: Math.round(waited / MINUTE) };
};

const cents = (usd: number) => Math.round(usd * 100) / 100;

const byStep = (spends: ReadonlyArray<Spend>): Record<string, number> => {
  const sums: Record<string, number> = {};
  for (const s of spends) sums[s.step] = (sums[s.step] ?? 0) + (s.usd ?? 0);
  return Object.fromEntries(Object.entries(sums).map(([step, usd]) => [step, cents(usd)]));
};

/** A model's name without its provider: logs say "claude-opus-5-5", settings "claude:claude-opus-5-5". */
const bare = (model: string) => model.slice(model.indexOf(":") + 1);

export type Overview = {
  readonly totals: {
    readonly lanes: number;
    readonly merged: number;
    readonly closed: number;
    readonly parked: number;
    readonly open: number;
    readonly usd: number;
    readonly usdPerMerged: number | null;
    readonly byStep: Record<string, number>;
    readonly fixRounds: number;
    readonly stalls: number;
    /** Mutants no test caught, at each lane's last passing checks: advice only. */
    readonly mutants: number;
  };
  readonly lanes: ReadonlyArray<{
    readonly lane: string;
    readonly outcome: Outcome;
    readonly workedMinutes: number | null;
    readonly waitedMinutes: number | null;
    readonly usd: number;
    readonly byStep: Record<string, number>;
    readonly fixRounds: number;
    readonly stalls: number;
    readonly mutants: number;
    readonly parks: ReadonlyArray<string>;
  }>;
  /** Every rule review findings were filed under, how often, and the owner's ratings of it in that repo. */
  readonly rules: ReadonlyArray<{
    readonly repo: string;
    readonly rule: string;
    readonly found: number;
    readonly fix: number;
    readonly noise: number;
    readonly open: number;
    /** Whether the check has earned blocking (ratings.ts). It never changes whether a finding blocks. */
    readonly mode: Mode;
  }>;
  /** Runs on a model other than the step's own in the settings: a backup took over, or the settings changed. */
  readonly offModel: ReadonlyArray<{ readonly step: string; readonly model: string; readonly runs: number }>;
};

/**
 * The overview of `lanes`. `ratings`: each repo's ratings. `models`: the model each step runs on now, by step name
 * (Triage, Plan, Review, Tests, Build, Fix).
 */
export const overviewOf = (
  lanes: ReadonlyArray<LaneFacts>,
  ratings: ReadonlyMap<string, ReadonlyArray<Rating>>,
  models: Readonly<Record<string, string>>,
): Overview => {
  const rows = lanes.map((l) => {
    const usd = l.spends.reduce((sum, s) => sum + (s.usd ?? 0), 0);
    const parks = l.events.flatMap((e) => (e._tag === "Stuck" ? [e.reason] : []));
    return {
      lane: `${l.repo}#${l.issue}`,
      outcome: outcomeOf(l.events),
      ...minutesOf(l),
      usd: cents(usd),
      byStep: byStep(l.spends),
      fixRounds: l.events.filter((e) => ROUND_STARTS.has(e._tag)).length,
      stalls: parks.filter((p) => p.startsWith("fixing has stalled")).length,
      mutants: (() => {
        const last = l.events.findLast((e) => e._tag === "Mutated");
        return last?._tag === "Mutated" ? last.survived.length + last.known : 0;
      })(),
      parks,
    };
  });
  const merged = rows.filter((r) => r.outcome === "merged");
  const usd = rows.reduce((sum, r) => sum + r.usd, 0);

  const repos = [...new Set(lanes.map((l) => l.repo))];
  const rules = repos.flatMap((repo) => {
    const mine = lanes.filter((l) => l.repo === repo);
    const found = mine.flatMap((l) => foundOf(l.issue, l.events));
    const merged = new Set(mine.filter((l) => mergedOf(l.events)).map((l) => String(l.issue)));
    const tallies = talliesOf(found, ratings.get(repo) ?? [], merged);
    return [...new Set(found.map((f) => f.rule))].map((rule) => {
      const tally = tallies.get(rule) ?? NONE;
      return { repo, rule, found: found.filter((f) => f.rule === rule).length, ...tally, mode: modeOf(tally) };
    });
  });

  const off = new Map<string, number>();
  for (const s of lanes.flatMap((l) => l.spends)) {
    const own = models[s.step];
    if (own !== undefined && bare(own) !== bare(s.model)) off.set(`${s.step}\n${s.model}`, (off.get(`${s.step}\n${s.model}`) ?? 0) + 1);
  }

  return {
    totals: {
      lanes: rows.length,
      merged: merged.length,
      closed: rows.filter((r) => r.outcome === "closed").length,
      parked: rows.filter((r) => r.outcome === "parked").length,
      open: rows.filter((r) => r.outcome === "open").length,
      usd: cents(usd),
      usdPerMerged: merged.length ? cents(merged.reduce((sum, r) => sum + r.usd, 0) / merged.length) : null,
      byStep: byStep(lanes.flatMap((l) => l.spends)),
      fixRounds: rows.reduce((sum, r) => sum + r.fixRounds, 0),
      stalls: rows.reduce((sum, r) => sum + r.stalls, 0),
      mutants: rows.reduce((sum, r) => sum + r.mutants, 0),
    },
    lanes: rows,
    rules: rules.sort((a, b) => b.found - a.found),
    offModel: [...off].map(([key, runs]) => {
      const [step = "", model = ""] = key.split("\n");
      return { step, model, runs };
    }),
  };
};
