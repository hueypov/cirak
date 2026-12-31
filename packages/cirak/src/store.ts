/**
 * Where lanes are kept: one ledger stream per issue, `lane/<owner>/<repo>/<n>`, holding its events oldest first, in a
 * SQLite file on this machine (`~/.cirak/ledger.db`, or `CIRAK_HOME`). An issue may have had several lanes, one after
 * the other: each `Restarted` ends the events of a closed one. The current lane is what comes after the last of them.
 *
 * An append names the revision it read, so two writers that read the same lane cannot both move it: the second is
 * refused and must read again.
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EntryId, Ledger, Revision } from "@kalfa/ledger";
import * as SqliteLedger from "@kalfa/ledger/sqlite";
import { Context, Effect, Layer, Schema, Stream } from "effect";
import { type Repo, repoText } from "./forge.ts";
import { apply, Event, type Lane, Refused, replay, type Rules, start } from "./lane.ts";
import type { Lease } from "./lock.ts";
import { home } from "./home.ts";
import { Rating } from "./ratings.ts";

/** One run's spend, kept beside the lane on `cost/<owner>/<repo>/<n>`. */
export const Spend = Schema.Struct({
  step: Schema.String,
  model: Schema.String,
  /** The session the run used, so it can be found in the logs. */
  session: Schema.NullOr(Schema.String),
  usd: Schema.NullOr(Schema.Number),
  /** Set on a resumed run whose `usd` is only what it added. Resumed rows from before this mark hold the session's total. */
  own: Schema.optionalKey(Schema.Literal(true)),
  input: Schema.Number,
  cacheWrite: Schema.Number,
  cacheRead: Schema.Number,
  output: Schema.Number,
});
export type Spend = typeof Spend.Type;

/** The highest total a session has reported so far. null: it has reported none. Pure. */
export const highestOf = (before: number | null, total: number | null): number | null =>
  before === null || total === null ? (before ?? total) : Math.max(before, total);

/**
 * What a resumed run added: the session's new total minus the highest before it, to a billionth of a dollar. A lower
 * total stays as reported, so a price is never negative. Pure.
 */
export const addedTo = (before: number, total: number): number =>
  total < before ? total : Math.round((total - before) * 1e9) / 1e9;

/**
 * The rows with each run's own price. A resumed row without the `own` mark holds its session's total, so what the
 * earlier rows of the same session, step and model had reached is taken off. Where a price is unknown, it stays. Pure.
 */
const ownPrices = (rows: ReadonlyArray<Spend>): ReadonlyArray<Spend> => {
  const highest = new Map<string, number>();
  return rows.map((row) => {
    if (row.own || row.session === null || row.usd === null) return row;
    const key = JSON.stringify([row.session, row.step, row.model]);
    const before = highest.get(key);
    highest.set(key, Math.max(before ?? 0, row.usd));
    return before === undefined ? row : { ...row, usd: addedTo(before, row.usd) };
  });
};

const legacy = Symbol("rules for the unsaved prefix");
/**
 * The issue's current lane. `events`: its own only. `before`: how many events the issue's history holds before them, from
 * closed lanes and their `Restarted`; missing: none.
 */
export type Kept = {
  readonly [legacy]?: Rules;
  readonly lane: Lane;
  readonly events: ReadonlyArray<Event>;
  readonly before?: number;
  readonly revision: number;
};

/** The current lane's part of these events, and how many come before it. Pure. */
const currentOf = (all: ReadonlyArray<Event>, before = 0): Pick<Kept, "events" | "before"> => {
  const from = all.findLastIndex((e) => e._tag === "Restarted") + 1;
  return { events: all.slice(from), before: before + from };
};

export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", { why: Schema.String }) {
  override get message() {
    return this.why;
  }
}

export class Store extends Context.Service<
  Store,
  {
    /** The issue's current lane, without the events of the closed lanes before it. */
    readonly read: (repo: Repo, issue: number, rules: Rules) => Effect.Effect<Kept, StoreError>;
    /** Applies `event` to the lane as it was read, and keeps it. Refused if the lane moved since. */
    readonly append: (repo: Repo, issue: number, kept: Kept, event: Event, rules: Rules) => Effect.Effect<Kept, StoreError>;
    /** Keeps what one run spent. */
    readonly spend: (repo: Repo, issue: number, spend: Spend) => Effect.Effect<void, StoreError>;
    /** Every run's spend on this issue, oldest first, each with its own price: old resumed rows are corrected here, not on the ledger. */
    readonly spent: (repo: Repo, issue: number) => Effect.Effect<ReadonlyArray<Spend>, StoreError>;
    /** Keeps the owner's rating of one finding. */
    readonly rate: (repo: Repo, rating: Rating) => Effect.Effect<void, StoreError>;
    /** Every rating in the repo, oldest first. */
    readonly ratings: (repo: Repo) => Effect.Effect<ReadonlyArray<Rating>, StoreError>;
    /** Every lane on the ledger, by repo ("owner/name") and issue. */
    readonly lanes: () => Effect.Effect<ReadonlyArray<{ readonly repo: string; readonly issue: number }>, StoreError>;
    /** Every event of the issue, closed lanes too, oldest first, not folded: what `cirak report` reads across repos with other settings. */
    readonly history: (repo: Repo, issue: number) => Effect.Effect<ReadonlyArray<Event>, StoreError>;
    /** The lane after each of its events, in the order of `history`, replayed as `read` does. Fails when the lane does not fold. */
    readonly trail: (repo: Repo, issue: number, rules: Rules) => Effect.Effect<ReadonlyArray<Lane>, StoreError>;
    /** When each of the issue's events was kept, in milliseconds, in the order of `history`. */
    readonly times: (repo: Repo, issue: number) => Effect.Effect<ReadonlyArray<number>, StoreError>;
    /** The lease on the issue's lane (lock.ts), and the revision it was read at. */
    readonly lease: (repo: Repo, issue: number) => Effect.Effect<{ readonly lease: Lease | null; readonly rev: number }, StoreError>;
    /** The rows of the lane's outside writes (writes.ts), oldest first. */
    readonly writes: (repo: Repo, issue: number) => Effect.Effect<ReadonlyArray<WriteRow>, StoreError>;
    /** Keeps one row of an outside write. The same row kept twice is kept once. */
    readonly wrote: (repo: Repo, issue: number, row: WriteRow) => Effect.Effect<void, StoreError>;
    /** Keeps a new lease, only if the lease is still at `rev`: two claims never both win. */
    readonly hold: (repo: Repo, issue: number, lease: Lease, rev: number) => Effect.Effect<void, StoreError>;
  }
>()("cirak/Store") {}

const streamOf = (repo: Repo, issue: number) => `lane/${repoText(repo)}/${issue}`;
const costOf = (repo: Repo, issue: number) => `cost/${repoText(repo)}/${issue}`;
const decodeEvent = Schema.decodeUnknownSync(Event);
const decodeSpend = Schema.decodeUnknownSync(Spend);
const ratingsOf = (repo: Repo) => `ratings/${repoText(repo)}`;
const decodeRating = Schema.decodeUnknownSync(Rating);
const lockOf = (repo: Repo, issue: number) => `lock/${repoText(repo)}/${issue}`;
const writesOf = (repo: Repo, issue: number) => `writes/${repoText(repo)}/${issue}`;
/** One row of an outside write: its intent, or that it is done and what it answered. */
export const WriteRow = Schema.Struct({
  kind: Schema.Literals(["intent", "done"]),
  key: Schema.String,
  answer: Schema.optionalKey(Schema.String),
});
export type WriteRow = typeof WriteRow.Type;
const decodeWriteRow = Schema.decodeUnknownSync(WriteRow);

/**
 * The ledger id of a write. A key the ledger takes as it is (letters, digits, `-`, `_`, `.`, `:`) stays readable;
 * any other, such as one holding a branch name like `huey/cirak-18`, goes by its hash, as kalfa's `child` does. Pure.
 */
export const writeId = (kind: string, key: string): EntryId => {
  const plain = `${kind}.${key}`;
  return /^[A-Za-z0-9_.:-]{1,255}$/u.test(plain) ? EntryId.make(plain) : EntryId.make(`${kind}.h:${createHash("sha256").update(key).digest("hex")}`);
};

/** `until` and `fence` are missing on holds from before leases: those never bind (until 0). */
const Hold = Schema.Struct({
  holder: Schema.NullOr(Schema.String),
  until: Schema.optionalKey(Schema.Number),
  fence: Schema.optionalKey(Schema.Int),
});
const decodeHold = Schema.decodeUnknownSync(Hold);
const encodeEvent = Schema.encodeSync(Event);

const SavedRules = Schema.Struct({
  rounds: Schema.Int,
  askBeforeShip: Schema.Boolean,
  testsFirst: Schema.Boolean,
  mutation: Schema.Boolean,
});
const decodeSettings = Schema.decodeUnknownSync(Schema.Struct({
  rules: Schema.optionalKey(SavedRules),
  prefixRules: Schema.optionalKey(SavedRules),
}));

/** config.ts allows 0–20 fixes. Mutation requires a test command. */
function* alternatives(current: Rules) {
  const limits = new Set([current.rounds, ...Array.from({ length: 21 }, (_, i) => i)]);
  for (const rounds of limits) {
    for (const askBeforeShip of [current.askBeforeShip, !current.askBeforeShip]) {
      for (const testsFirst of [current.testsFirst, !current.testsFirst]) {
        for (const mutation of [current.mutation, !current.mutation]) {
          if (testsFirst || !mutation) yield { rounds, askBeforeShip, testsFirst, mutation };
        }
      }
    }
  }
}

/** The lane after each event, each replayed under its own rules. */
const trailOf = (events: ReadonlyArray<Event>, rulesAt: (index: number) => Rules): ReadonlyArray<Lane> => {
  let lane = start;
  return events.map((event, index) => (lane = replay(lane, event, rulesAt(index))));
};

/** Only old streams need inference. One set of rules must explain the entire history. */
const recover = (events: ReadonlyArray<Event>, current: Rules) => {
  try {
    return { trail: trailOf(events, () => current), rules: current };
  } catch (original) {
    if (!(original instanceof Refused)) throw original;
    for (const rules of alternatives(current)) {
      try {
        return { trail: trailOf(events, () => rules), rules };
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
      }
    }
    throw original;
  }
};

const make = Effect.gen(function* () {
  const ledger = yield* Ledger;

  /** All of an issue's events and the lane after each, under the rules saved beside them. `legacyRules`: the rules found for a lane that saved none. */
  const replayed = (repo: Repo, issue: number, rules: Rules) =>
    ledger.read(streamOf(repo, issue), Revision.make(0)).pipe(
      Stream.runCollect,
      Effect.mapError((e) => new StoreError({ why: `could not read the lane: ${e._tag}` })),
      Effect.flatMap((entries) =>
        Effect.try({
          try: () => {
            const rows = [...entries];
            const events = rows.map((entry) => decodeEvent({ _tag: entry.type, ...(entry.body as object) }));
            const revision = rows.at(-1)?.revision ?? 0;
            const settings = rows.map((entry) => decodeSettings(entry.body));
            const first = settings.findIndex((entry) => entry.rules !== undefined);
            if (first === -1 && events.length > 0) {
              const recovered = recover(events, rules);
              return { trail: recovered.trail, events, revision, legacyRules: recovered.rules };
            }
            const prefix = settings[first]?.prefixRules;
            const trail = trailOf(events, (index) => {
              const saved = index < first ? prefix : settings[index]!.rules;
              if (!saved) throw new Error("missing recorded lane rules");
              return saved;
            });
            return { trail, events, revision, legacyRules: null };
          },
          catch: (e) => new StoreError({ why: `the lane on the ledger does not fold: ${e instanceof Error ? e.message : e}` }),
        }),
      ),
    );

  const read: Store["Service"]["read"] = (repo, issue, rules) =>
    replayed(repo, issue, rules).pipe(
      Effect.map(({ trail, events, revision, legacyRules }) => ({
        lane: trail.at(-1) ?? start,
        ...currentOf(events),
        revision,
        ...(legacyRules && { [legacy]: legacyRules }),
      })),
    );
  const trail: Store["Service"]["trail"] = (repo, issue, rules) => replayed(repo, issue, rules).pipe(Effect.map((r) => r.trail));

  const append: Store["Service"]["append"] = (repo, issue, kept, event, rules) =>
    Effect.gen(function* () {
      const lane = yield* Effect.try({
        try: () => apply(kept.lane, event, rules),
        catch: (e) => new StoreError({ why: e instanceof Error ? e.message : String(e) }),
      });
      const saved: Event = event._tag === "ReviewFailed" && event.found?.length ? { ...event, foundIds: "lane" } : event;
      const { _tag, ...fields } = encodeEvent(saved) as { _tag: string };
      const prefixRules = kept[legacy];
      const body = { ...fields, rules, ...(prefixRules && { prefixRules }) };
      // Counted over the whole stream: a new lane's first event must not reuse the id of a closed lane's.
      const n = (kept.before ?? 0) + kept.events.length + 1;
      const placed = yield* ledger
        .append(streamOf(repo, issue), EntryId.make(`${n}-${_tag}`), { type: _tag, body }, {
          expectedRevision: Revision.make(kept.revision),
        })
        .pipe(Effect.mapError((e) => new StoreError({ why: `the lane moved or could not be kept: ${e._tag}` })));
      return { lane, ...currentOf([...kept.events, saved], kept.before), revision: placed.revision };
    });

  const spent: Store["Service"]["spent"] = (repo, issue) =>
    ledger.read(costOf(repo, issue), Revision.make(0)).pipe(
      Stream.runCollect,
      Effect.map((entries) => [...entries]),
      Effect.mapError((e) => new StoreError({ why: `could not read the spend: ${e._tag}` })),
    ).pipe(
      Effect.flatMap((entries) =>
        Effect.try({
          try: () => ownPrices(entries.map((entry) => decodeSpend(entry.body))),
          catch: (e) => new StoreError({ why: `the spend on the ledger does not read: ${e instanceof Error ? e.message : e}` }),
        }),
      ),
    );

  const spend: Store["Service"]["spend"] = (repo, issue, entry) =>
    ledger.read(costOf(repo, issue), Revision.make(0)).pipe(
      Stream.runCollect,
      Effect.flatMap((entries) => {
        const all = [...entries];
        return ledger.append(costOf(repo, issue), EntryId.make(`${all.length + 1}-spend`), { type: "Spend", body: entry }, {
          expectedRevision: Revision.make(all.length === 0 ? 0 : all.at(-1)!.revision),
        });
      }),
      Effect.asVoid,
      Effect.mapError((e) => new StoreError({ why: `could not keep the spend: ${e._tag}` })),
    );

  /** Every entry of a side stream (spend, ratings), decoded. */
  const all = <A>(stream: string, decode: (body: unknown) => A, what: string) =>
    ledger.read(stream, Revision.make(0)).pipe(
      Stream.runCollect,
      Effect.mapError((e) => new StoreError({ why: `could not read the ${what}: ${e._tag}` })),
      Effect.flatMap((entries) =>
        Effect.try({
          try: () => [...entries].map((entry) => decode(entry.body)),
          catch: (e) => new StoreError({ why: `the ${what} on the ledger does not read: ${e instanceof Error ? e.message : e}` }),
        }),
      ),
    );

  /** Adds one entry at the end of a side stream. */
  const add = (stream: string, type: string, body: Schema.Json, what: string) =>
    ledger.read(stream, Revision.make(0)).pipe(
      Stream.runCollect,
      Effect.flatMap((entries) => {
        const had = [...entries];
        return ledger.append(stream, EntryId.make(`${had.length + 1}-${type.toLowerCase()}`), { type, body }, {
          expectedRevision: Revision.make(had.length === 0 ? 0 : had.at(-1)!.revision),
        });
      }),
      Effect.asVoid,
      Effect.mapError((e) => new StoreError({ why: `could not keep the ${what}: ${e._tag}` })),
    );

  const rate: Store["Service"]["rate"] = (repo, rating) => add(ratingsOf(repo), "Rating", rating, "rating");
  const ratings: Store["Service"]["ratings"] = (repo) => all(ratingsOf(repo), decodeRating, "ratings");

  const lanes: Store["Service"]["lanes"] = () =>
    ledger.streams("lane/").pipe(
      Stream.runCollect,
      Effect.map((names) =>
        [...names].flatMap((name) => {
          const [, owner, repo, issue] = name.split("/");
          return owner && repo && /^\d+$/.test(issue ?? "") ? [{ repo: `${owner}/${repo}`, issue: Number(issue) }] : [];
        }),
      ),
      Effect.mapError((e) => new StoreError({ why: `could not list the lanes: ${e._tag}` })),
    );
  const history: Store["Service"]["history"] = (repo, issue) =>
    ledger.read(streamOf(repo, issue), Revision.make(0)).pipe(
      Stream.runCollect,
      Effect.mapError((e) => new StoreError({ why: `could not read the lane: ${e._tag}` })),
      Effect.flatMap((entries) =>
        Effect.try({
          try: () => [...entries].map((entry) => decodeEvent({ _tag: entry.type, ...(entry.body as object) })),
          catch: (e) => new StoreError({ why: `a lane event does not decode: ${e instanceof Error ? e.message : e}` }),
        }),
      ),
    );
  const times: Store["Service"]["times"] = (repo, issue) =>
    ledger.read(streamOf(repo, issue), Revision.make(0)).pipe(
      Stream.runCollect,
      Effect.map((entries) => [...entries].map((entry) => entry.arrivedAt)),
      Effect.mapError((e) => new StoreError({ why: `could not read the lane: ${e._tag}` })),
    );

  const lease: Store["Service"]["lease"] = (repo, issue) =>
    ledger.read(lockOf(repo, issue), Revision.make(0)).pipe(
      Stream.runCollect,
      Effect.mapError((e) => new StoreError({ why: `could not read the lock: ${e._tag}` })),
      Effect.flatMap((entries) =>
        Effect.try({
          try: () => {
            const last = [...entries].at(-1);
            if (last === undefined) return { lease: null, rev: 0 };
            const h = decodeHold(last.body);
            return { lease: { holder: h.holder, until: h.until ?? 0, fence: h.fence ?? 0 }, rev: last.revision };
          },
          catch: (e) => new StoreError({ why: `the lock on the ledger does not read: ${e instanceof Error ? e.message : e}` }),
        }),
      ),
    );
  const writes: Store["Service"]["writes"] = (repo, issue) => all(writesOf(repo, issue), decodeWriteRow, "writes");
  const wrote: Store["Service"]["wrote"] = (repo, issue, row) =>
    ledger.append(writesOf(repo, issue), writeId(row.kind, row.key), { type: "Write", body: row }).pipe(
      Effect.asVoid,
      Effect.catchTag("IdReused", () => Effect.void),
      Effect.mapError((e) => new StoreError({ why: `could not keep the write: ${e._tag}` })),
    );
  const hold: Store["Service"]["hold"] = (repo, issue, next, rev) =>
    ledger
      .append(lockOf(repo, issue), EntryId.make(`${rev + 1}-hold`), { type: "Hold", body: next }, { expectedRevision: Revision.make(rev) })
      .pipe(
        Effect.asVoid,
        Effect.mapError((e) => new StoreError({ why: e._tag === "RevisionConflict" || e._tag === "IdReused" ? "another operator took the lane at the same moment" : `could not keep the lock: ${e._tag}` })),
      );

  return Store.of({ read, append, spend, spent, rate, ratings, lanes, history, trail, times, writes, wrote, lease, hold });
});

/** The store over whatever Ledger is given: the memory ledger in tests. */
export const testLayer = Layer.effect(Store, make);

export { home } from "./home.ts";

/** How long a read or write waits while another command writes the file, in milliseconds. */
const BUSY_MS = 5_000;

/** The store on this machine's SQLite file. The file stays open for the process. */
export const layer = Layer.unwrap(
  Effect.sync(() => {
    mkdirSync(home(), { recursive: true });
    const db = new DatabaseSync(join(home(), "ledger.db"), { timeout: BUSY_MS });
    return Layer.effect(Store, make).pipe(Layer.provide(SqliteLedger.layer(SqliteLedger.fromNodeSqlite(db))));
  }),
);
