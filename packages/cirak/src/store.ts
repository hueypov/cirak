/**
 * Where lanes are kept: one ledger stream per issue, `lane/<owner>/<repo>/<n>`, holding its events oldest first, in a
 * SQLite file on this machine (`~/.cirak/ledger.db`, or `CIRAK_HOME`).
 *
 * An append names the revision it read, so two writers that read the same lane cannot both move it: the second is
 * refused and must read again.
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EntryId, Ledger, Revision } from "@kalfa/ledger";
import * as SqliteLedger from "@kalfa/ledger/sqlite";
import { Context, Effect, Layer, Schema, Stream } from "effect";
import { type Repo, repoText } from "./forge.ts";
import { apply, Event, type Lane, type Rules, start } from "./lane.ts";

export type Kept = { readonly lane: Lane; readonly events: ReadonlyArray<Event>; readonly revision: number };

export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", { why: Schema.String }) {
  override get message() {
    return this.why;
  }
}

export class Store extends Context.Service<
  Store,
  {
    readonly read: (repo: Repo, issue: number, rules: Rules) => Effect.Effect<Kept, StoreError>;
    /** Applies `event` to the lane as it was read, and keeps it. Refused if the lane moved since. */
    readonly append: (repo: Repo, issue: number, kept: Kept, event: Event, rules: Rules) => Effect.Effect<Kept, StoreError>;
  }
>()("cirak/Store") {}

const streamOf = (repo: Repo, issue: number) => `lane/${repoText(repo)}/${issue}`;
const decodeEvent = Schema.decodeUnknownSync(Event);
const encodeEvent = Schema.encodeSync(Event);

const make = Effect.gen(function* () {
  const ledger = yield* Ledger;

  const read: Store["Service"]["read"] = (repo, issue, rules) =>
    ledger.read(streamOf(repo, issue), Revision.make(0)).pipe(
      Stream.runCollect,
      Effect.mapError((e) => new StoreError({ why: `could not read the lane: ${e._tag}` })),
      Effect.flatMap((entries) =>
        Effect.try({
          try: () => {
            const events = [...entries].map((entry) => decodeEvent({ _tag: entry.type, ...(entry.body as object) }));
            const lane = events.reduce<Lane>((at, event) => apply(at, event, rules), start);
            return { lane, events, revision: entries.length === 0 ? 0 : [...entries].at(-1)!.revision };
          },
          catch: (e) => new StoreError({ why: `the lane on the ledger does not fold: ${e instanceof Error ? e.message : e}` }),
        }),
      ),
    );

  const append: Store["Service"]["append"] = (repo, issue, kept, event, rules) =>
    Effect.gen(function* () {
      const lane = yield* Effect.try({
        try: () => apply(kept.lane, event, rules),
        catch: (e) => new StoreError({ why: e instanceof Error ? e.message : String(e) }),
      });
      const { _tag, ...body } = encodeEvent(event) as { _tag: string };
      const placed = yield* ledger
        .append(streamOf(repo, issue), EntryId.make(`${kept.events.length + 1}-${_tag}`), { type: _tag, body }, {
          expectedRevision: Revision.make(kept.revision),
        })
        .pipe(Effect.mapError((e) => new StoreError({ why: `the lane moved or could not be kept: ${e._tag}` })));
      return { lane, events: [...kept.events, event], revision: placed.revision };
    });

  return Store.of({ read, append });
});

/** The store over whatever Ledger is given: the memory ledger in tests. */
export const testLayer = Layer.effect(Store, make);

export const home = () => process.env.CIRAK_HOME ?? join(homedir(), ".cirak");

/** The store on this machine's SQLite file. The file stays open for the process. */
export const layer = Layer.unwrap(
  Effect.sync(() => {
    mkdirSync(home(), { recursive: true });
    const db = new DatabaseSync(join(home(), "ledger.db"));
    return Layer.effect(Store, make).pipe(Layer.provide(SqliteLedger.layer(SqliteLedger.fromNodeSqlite(db))));
  }),
);
