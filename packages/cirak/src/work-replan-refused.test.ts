import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { defaults, rulesOf } from "./config.ts";
import { Forge } from "./forge.ts";
import { type Event, isOwners } from "./lane.ts";
import { Store, testLayer } from "./store.ts";
import { say, type Target } from "./work.ts";

// Issue #77: the owner's two new answers to the rule changes, where they do not fit.

const t: Target = { repo: { owner: "acme", name: "web" }, issue: 77, root: "/nowhere", config: defaults };
const planned: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["it works"] },
  { _tag: "Planned", plan: "Do it." },
];

/** Says `words` to a lane at the plan's approval. A refusal reaches no forge, so the fake has none of its methods. */
const refusalOf = (words: Parameters<typeof say>[1]) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      const rules = rulesOf(t.config);
      let kept = yield* store.read(t.repo, t.issue, rules);
      for (const event of planned) kept = yield* store.append(t.repo, t.issue, kept, event, rules);
      const refused = yield* say(t, words).pipe(Effect.flip);
      const after = yield* store.read(t.repo, t.issue, rules);
      return { why: refused.why, events: after.events.length };
    }).pipe(Effect.provideService(Forge, {} as typeof Forge.Service), Effect.provide(Layer.fresh(testLayer.pipe(Layer.provide(MemoryLedger.layer()))))) as Effect.Effect<
      { why: string; events: number },
      unknown,
      never
    >,
  );

describe("the owner's answers to the rule changes, at another step", () => {
  it("refuses to go back to planning from a plan that waits on its yes, and keeps no event", async () => {
    const { why, events } = await refusalOf({ changes: "plan it smaller", replan: true });
    expect(why).toContain("AwaitPlanOk");
    expect(why).toContain("--replan");
    expect(events).toBe(planned.length);
  });

  it("refuses a drop there, and says where one is taken", async () => {
    const { why, events } = await refusalOf({ cut: "not this one", drop: ["AGENTS.md"] });
    expect(why).toContain("AwaitPlanOk");
    expect(why).toContain("rule changes");
    expect(events).toBe(planned.length);
  });

  it("counts a drop as the owner's own event", () => {
    expect(isOwners({ _tag: "ExamCut", note: "n", drop: ["AGENTS.md"] })).toBe(true);
  });
});
