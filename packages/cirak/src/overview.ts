/**
 * `cirak report`: every lane on the ledger at a glance, for the chat to sum up. Read from the events, the spends, and
 * the lane after each event, which the store replays under the settings saved with it. Pure: the store hands it these.
 */
import { type Event, isOwners, type Lane } from "./lane.ts";
import { foundOf, mergedOf, modeOf, type Mode, NONE, type Rating, talliesOf } from "./ratings.ts";
import type { Spend } from "./store.ts";

export type LaneFacts = {
  readonly repo: string;
  readonly issue: number;
  /** The issue's whole history: closed lanes before the newest one too. */
  readonly events: ReadonlyArray<Event>;
  readonly spends: ReadonlyArray<Spend>;
  /** When each event was kept, in milliseconds, in the order of `events`. */
  readonly at?: ReadonlyArray<number>;
  /** The lane after each event, in the order of `events`; null or missing when it does not replay. */
  readonly trail?: ReadonlyArray<Lane> | null;
};

/** Where a lane ended up. */
export type Outcome = "merged" | "closed" | "parked" | "open";

const ROUND_STARTS: ReadonlySet<Event["_tag"]> = new Set(["ChecksFailed", "ReviewFailed", "MainConflicts", "CiFailed", "FilesPutBack"]);

/** How a lane ended, why it parked each time, and how many of those stops were fixing that ended without passing. */
type Ending = { readonly outcome: Outcome; readonly parks: ReadonlyArray<string>; readonly stalls: number };

/** For a lane that does not replay: its last deciding event, and the stops saved as `Stuck`. */
const endingFromEvents = (events: ReadonlyArray<Event>): Ending => {
  const parks = events.flatMap((e) => (e._tag === "Stuck" ? [e.reason] : []));
  const last = events.findLast(
    (e) =>
      e._tag === "Merged" ||
      e._tag === "NotActionable" ||
      e._tag === "ClosedByOwner" ||
      e._tag === "Restarted" ||
      e._tag === "Started" ||
      e._tag === "Stuck" ||
      e._tag === "Resumed",
  );
  const outcome = (): Outcome => {
    if (last?._tag === "Merged") return "merged";
    if (last?._tag === "NotActionable" || last?._tag === "ClosedByOwner") return "closed";
    return events.at(-1)?._tag === "Stuck" ? "parked" : "open";
  };
  return { outcome: outcome(), parks, stalls: parks.filter((p) => p.startsWith("fixing has stalled")).length };
};

/**
 * From the replayed lane. Any event on a parked lane moves it on, so each Parked state is one stop. A stop for spent
 * rounds or stalled fixing carries `stop`; one on a conflict with main has none, but nothing else parks on that event.
 */
const endingFromTrail = (events: ReadonlyArray<Event>, trail: ReadonlyArray<Lane>): Ending => {
  const stops = trail.flatMap((lane, i) =>
    lane._tag === "Parked" ? [{ reason: lane.reason, stalled: lane.stop !== undefined || events[i]?._tag === "MainConflicts" }] : [],
  );
  const last = trail.at(-1)?._tag;
  return {
    outcome: last === "Done" ? "merged" : last === "Closed" ? "closed" : last === "Parked" ? "parked" : "open",
    parks: stops.map((s) => s.reason),
    stalls: stops.filter((s) => s.stalled).length,
  };
};

const MINUTE = 60_000;

/**
 * The issue's minutes from its first event to its last. Time that ends in the owner's answer, or in their start of a new
 * lane after a closed one (Restarted, Started), is waiting; the rest is work. Both null when there are no times.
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

/** The runs with no known price. A run priced at $0 is not one. */
const unpricedOf = (spends: ReadonlyArray<Spend>): number => spends.filter((s) => s.usd === null).length;

/** A model's name without its provider: logs say "claude-opus-5-5", settings "claude:claude-opus-5-5". */
const bare = (model: string) => model.slice(model.indexOf(":") + 1);

export type Overview = {
  readonly totals: {
    readonly lanes: number;
    readonly merged: number;
    readonly closed: number;
    readonly parked: number;
    readonly open: number;
    /** The sum of the known prices. */
    readonly usd: number;
    /** Runs with no known price, which `usd` leaves out. */
    readonly unpriced: number;
    readonly usdPerMerged: number | null;
    readonly byStep: Record<string, number>;
    readonly fixRounds: number;
    /** Stops where the fix rounds were spent or fixing stalled, also those the owner has since moved on from. */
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
    readonly unpriced: number;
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
    const { outcome, parks, stalls } = l.trail ? endingFromTrail(l.events, l.trail) : endingFromEvents(l.events);
    return {
      lane: `${l.repo}#${l.issue}`,
      outcome,
      ...minutesOf(l),
      usd: cents(usd),
      unpriced: unpricedOf(l.spends),
      byStep: byStep(l.spends),
      fixRounds: l.events.filter((e) => ROUND_STARTS.has(e._tag)).length,
      stalls,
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
      unpriced: rows.reduce((sum, r) => sum + r.unpriced, 0),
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
