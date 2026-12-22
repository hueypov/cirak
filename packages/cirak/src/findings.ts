/**
 * What a lane's reviews found: each finding under an id code gives it (tea: stages/review/sheet.ts, `idOf`), and whether
 * it is open or closed. The state is worked out from the lane's events and kept nowhere else, so no copy can disagree.
 */
import { createHash } from "node:crypto";
import { Schema } from "effect";
import type { Event } from "./lane.ts";
import type { Place } from "./review.ts";
import { type Kind, KINDS } from "./rubric.ts";

/** Where a finding came from. */
export const From = Schema.Union([
  Schema.Struct({ source: Schema.Literal("criterion"), id: Schema.String }),
  Schema.Struct({ source: Schema.Literal("check"), name: Schema.String }),
  Schema.Struct({ source: Schema.Literal("deviation"), about: Schema.String }),
  Schema.Struct({ source: Schema.Literal("rule"), file: Schema.String, rule: Schema.String }),
  Schema.Struct({ source: Schema.Literal("decision"), id: Schema.String }),
]);
export type From = typeof From.Type;

/** One finding as a review's event keeps it. */
export const Raised = Schema.Struct({
  /** Made by `idOf`, never by the reviewer. */
  id: Schema.NonEmptyString,
  kind: Schema.Literals(KINDS),
  from: From,
  /** The file the finding points at (`at.file`); null when it points at none. */
  file: Schema.NullOr(Schema.String),
  fault: Schema.String,
  /** The full point, as `findingText` writes it. */
  text: Schema.String,
  /** What it does: sends the work back, is only shown, or asks the owner about one of their decisions. */
  role: Schema.Literals(["blocks", "advice", "dispute"]),
});
export type Raised = typeof Raised.Type;

export type LaneFinding = Raised & { readonly state: "open" | "closed" };

const plain = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

/** Written out field by field: the order of an object's keys must not reach the id. */
const originOf = (from: From): ReadonlyArray<string> => {
  switch (from.source) {
    case "criterion":
    case "decision":
      return [from.source, from.id];
    case "check":
      return [from.source, plain(from.name)];
    case "deviation":
      return [from.source, plain(from.about)];
    case "rule":
      return [from.source, from.file, plain(from.rule)];
  }
};

/**
 * A finding's id: its kind, a dash, and 8 hex characters of a hash over its kind, origin, file and fault. Case and
 * spacing of free text do not count. Lines, proof and wants stay out, so the id holds when they change. A fault said in
 * other words is another id: code cannot tell that two sentences mean one thing. Pure.
 */
export const idOf = (found: { readonly kind: Kind; readonly from: From; readonly at: Place | null; readonly fault: string }): string => {
  const what = JSON.stringify([found.kind, originOf(found.from), found.at?.file ?? null, plain(found.fault)]);
  return `${found.kind}-${createHash("sha256").update(what).digest("hex").slice(0, 8)}`;
};

/**
 * Every finding the lane's reviews raised, once each, in the order first raised, as last raised. A finished review opens
 * what it raises and closes the rest; the owner's answer closes the points against their decisions. A review that gave
 * no verdict is no event here, so it changes nothing. Pure.
 */
export const findingsOf = (events: ReadonlyArray<Event>): ReadonlyArray<LaneFinding> => {
  const all = new Map<string, LaneFinding>();
  const close = (which: (f: LaneFinding) => boolean) => {
    for (const [id, f] of all) if (which(f)) all.set(id, { ...f, state: "closed" });
  };
  for (const e of events) {
    if (e._tag === "ReviewFailed" || e._tag === "ReviewPassed") {
      close(() => true);
      for (const r of e.raised ?? []) all.set(r.id, { ...r, state: "open" });
    }
    if (e._tag === "DecisionKept" || e._tag === "DecisionChanged") close((f) => f.role === "dispute");
  }
  return [...all.values()];
};

/** The ids of the findings a review once raised in one of these texts. A finding's text changes when its lines move; its id does not. Pure. */
export const idsRaisedAs = (events: ReadonlyArray<Event>, texts: ReadonlyArray<string>): ReadonlySet<string> =>
  new Set(
    events.flatMap((e) =>
      e._tag === "ReviewFailed" || e._tag === "ReviewPassed" ? (e.raised ?? []).filter((r) => texts.includes(r.text)).map((r) => r.id) : [],
    ),
  );
