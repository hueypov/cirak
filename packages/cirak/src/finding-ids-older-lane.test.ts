import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer } from "effect";
import { expect, it } from "vitest";
import { briefOf } from "./briefs.ts";
import { defaults } from "./config.ts";
import type { Repo } from "./forge.ts";
import type { Event, Rules } from "./lane.ts";
import { type Kept, Store, testLayer } from "./store.ts";

// Issue #33: a lane whose failed review was kept before findings had ids still loads and gets its fix prompt.

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 33;
const sha = "a".repeat(40);
const findings = [
  "[bug] src/lock.ts:10 — the lease never expires — shows: ran it — wants: an expired lease frees the lane",
  "c1 not met src/lock.ts:20-22 — a live lease is dropped — shows: read it (read) — wants: a live lease is kept",
] as const;

it("p13: a lane with a failed review from before ids loads, reaches its fix round, and its prompt shows each finding", async () => {
  const old: ReadonlyArray<Event> = [
    { _tag: "Triaged", doneWhen: ["a live lease is kept"] },
    { _tag: "Planned", plan: "the plan" },
    { _tag: "PlanApproved" },
    { _tag: "Built" },
    { _tag: "ChecksPassed", sha },
    { _tag: "ReviewFailed", sha, findings, breaks: [true, false], advice: ["[tests-prove-it] no test for a zero lease"] },
  ];
  const written: Event = { _tag: "TestsWritten", sha: "b".repeat(40), files: ["src/lock-lease.test.ts"], checked: [] };
  // With no test writer the review leads straight to the fix; with one, its step comes between.
  for (const testsFirst of [false, true]) {
    const rules: Rules = { rounds: 3, askBeforeShip: false, testsFirst, mutation: false };
    const kept = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* Store;
        let at: Kept = yield* store.read(repo, ISSUE, rules);
        for (const e of testsFirst ? [...old, written] : old) at = yield* store.append(repo, ISSUE, at, e, rules);
        return yield* store.read(repo, ISSUE, rules);
      }).pipe(Effect.provide(testLayer.pipe(Layer.provide(MemoryLedger.layer())))) as Effect.Effect<Kept, unknown, never>,
    );
    const lane = kept.lane;
    if (lane._tag !== "Fix") throw new Error(`expected Fix, got ${lane._tag}`);
    const info = { title: "Free a lane", body: "body", url: "https://github.com/acme/web/issues/33", open: true };
    const lines = briefOf(lane, repo, ISSUE, info, defaults, []).split("\n");
    // The prompt it gets today: the text alone, with nothing where an id would be.
    for (const text of findings) expect(lines).toContain(`- ${text}`);
  }
});
