/**
 * Writes that leave this machine and that a step makes before it keeps its event, made safe to run again, as tea's
 * idempotency gate (hosted/idempotency.ts): opening the PR, and merging it. Each goes out at most once per key.
 *
 * Before a write is sent, its intent is a row on `writes/<owner>/<repo>/<n>` under `intent.<key>`. Once sent, a
 * second row, `done.<key>`, holds what it answered. A step that runs again (a crash, a take-over) finds the rows:
 *
 *   done     the answer, from the ledger. Nothing is sent.
 *   intent   it may have gone out, or not: the world is read first (`look`). Found: the done row is written, and
 *            nothing is sent. Not found: it is sent now.
 *   neither  nothing was ever sent: the intent row first, then the send.
 *
 * Just before the send, `guard` checks the operator still holds the lane (lock.ts): one whose lease was taken sends
 * nothing.
 *
 * Other writes need no gate: a step's comment and label go out after its event is kept, so no step sends them twice;
 * pushes of one commit, closing an issue and setting a label change nothing when done again.
 */
import { Effect } from "effect";
import type { Repo } from "./forge.ts";
import { Store, type StoreError } from "./store.ts";

/** One write: its key (letters, digits, `.`, `:`, `-`), how to find it out there, and how to send it. */
export type Write<A> = {
  readonly key: string;
  readonly look: Effect.Effect<A | null, string>;
  readonly send: Effect.Effect<A, string>;
  readonly encode: (a: A) => string;
  readonly decode: (text: string) => A;
};

/** A write sent once per key, whatever runs it again. */
export const once = <A>(repo: Repo, issue: number, write: Write<A>, guard: Effect.Effect<void, StoreError, Store>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const rows = yield* store.writes(repo, issue).pipe(Effect.mapError((e) => e.why));
    const done = rows.find((r) => r.kind === "done" && r.key === write.key);
    if (done?.answer !== undefined) return write.decode(done.answer);
    if (rows.some((r) => r.kind === "intent" && r.key === write.key)) {
      const found = yield* write.look;
      if (found !== null) {
        yield* store.wrote(repo, issue, { kind: "done", key: write.key, answer: write.encode(found) }).pipe(Effect.mapError((e) => e.why));
        return found;
      }
    } else yield* store.wrote(repo, issue, { kind: "intent", key: write.key }).pipe(Effect.mapError((e) => e.why));
    yield* guard.pipe(Effect.mapError((e) => e.why));
    const answer = yield* write.send;
    yield* store.wrote(repo, issue, { kind: "done", key: write.key, answer: write.encode(answer) }).pipe(Effect.mapError((e) => e.why));
    return answer;
  });
