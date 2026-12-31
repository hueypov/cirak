import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { expect, it } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import { type Event, judgedIds, type Lane } from "./lane.ts";
import { Lean } from "./lean.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { move, next, say, type Target } from "./work.ts";

const repo: Repo = { owner: "acme", name: "shop" };
const issue = 96;
// A repo that sets nothing: the code's own defaults.
const config: Config = defaults;
const target: Target = { repo, issue, root: "/nowhere", config };
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

const BREAKS = "the total is wrong for an empty basket";
const TYPO = "the heading has a typo";
const AS_IS = /merge (it )?as (it )?is/i;
const CUT = /\bcut\b/i;
const CLOSE = /\bclose\b/i;

const toCheck: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["the total is right", "the heading is right"] },
  { _tag: "Planned", plan: "Add up the basket" },
  { _tag: "PlanApproved" },
  { _tag: "Built" },
];
const reviewFailed = (sha: string, breaks: ReadonlyArray<boolean>): Event => ({ _tag: "ReviewFailed", sha, findings: [BREAKS, TYPO], breaks });
/** Built, reviewed, fixed once, and the review fails again. */
const reviewStop = (breaks: ReadonlyArray<boolean> = [true, false]): ReadonlyArray<Event> => [
  ...toCheck,
  { _tag: "ChecksPassed", sha: A },
  reviewFailed(A, [true, true]),
  { _tag: "Fixed" },
  { _tag: "ChecksPassed", sha: B },
  reviewFailed(B, breaks),
];

const run = <X>(effect: Effect.Effect<X, unknown, Store | Forge | Lean>) => {
  const comments: Array<string> = [];
  const no = () => Effect.die("not used in this test");
  const forge = {
    canonical: no, defaultBranch: no, openPr: no, prFor: no, issues: no, pr: no, login: no, reviews: no, checkRuns: no, merge: no,
    issue: () => Effect.succeed({ title: "Totals", body: "Add up the basket", url: "https://github.com/acme/shop/issues/96", open: true }),
    comment: (_repo: Repo, _n: number, body: string) =>
      Effect.sync(() => {
        comments.push(body);
        return { url: "https://github.com/acme/shop/issues/96#issuecomment-1" };
      }),
    setLabel: () => Effect.void,
    closeIssue: () => Effect.void,
  } as unknown as Forge["Service"];
  return Effect.runPromise(
    effect.pipe(
      Effect.provideService(Forge, forge),
      Effect.provideService(Lean, { run: () => Effect.die("no agent runs in this test") } as unknown as Lean["Service"]),
      Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
    ) as Effect.Effect<X, unknown, never>,
  ).then((value) => ({ value, comments }));
};

const readNow = Effect.gen(function* () {
  return yield* (yield* Store).read(repo, issue, rulesOf(config));
});
const reach = (events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    let kept: Kept = yield* readNow;
    for (const event of events) kept = yield* move(target, kept, event);
    return kept;
  });
const stopOf = (lane: Lane) => (lane._tag === "Parked" ? lane.stop : undefined);

it("p1: after one failed fix round the lane stops, and the owner's chat gives each finding's answer and the three choices", async () => {
  const stopAt = (events: ReadonlyArray<Event>) =>
    run(
      Effect.gen(function* () {
        const { lane } = yield* reach(events);
        const asked = yield* next(target);
        return { lane, ask: asked.mover === "person" ? asked.ask : "" };
      }),
    );
  const stopped = await stopAt(reviewStop([true, false]));
  const { lane, ask } = stopped.value;
  expect(lane._tag).toBe("Parked");
  expect(stopOf(lane)?.left).toEqual([
    { text: expect.stringContaining(BREAKS), breaks: true },
    { text: expect.stringContaining(TYPO), breaks: false },
  ]);

  const comment = stopped.comments.at(-1)!;
  expect(comment).toContain(BREAKS);
  expect(comment).toContain(TYPO);
  expect(comment).not.toMatch(/normal run/i);
  for (const choice of [AS_IS, CUT, CLOSE]) {
    expect(ask).toMatch(choice);
    expect(comment).not.toMatch(choice);
  }

  // The answer is shown for each finding: changing either one changes what the owner reads.
  const others = await Promise.all([[false, true], [true, true], [false, false]].map((breaks) => stopAt(reviewStop(breaks))));
  expect(new Set([ask, ...others.map((o) => o.value.ask)]).size).toBe(4);

  // A review that gave no answer is shown as such.
  const silent = await stopAt([...reviewStop().slice(0, -1), { _tag: "ReviewFailed", sha: B, findings: [BREAKS, TYPO] }]);
  expect(silent.value.ask.match(/breaks a normal run: not said/g)).toHaveLength(2);
});

it("p2: a stop on failing checks does not offer merge as it is, and refuses the owner's approve", async () => {
  const { value, comments } = await run(
    Effect.gen(function* () {
      const before = yield* reach([
        ...toCheck,
        { _tag: "ChecksFailed", sha: A, output: "1 test is red" },
        { _tag: "Fixed" },
        { _tag: "ChecksFailed", sha: B, output: "1 test is red" },
      ]);
      const asked = yield* next(target);
      const answer = yield* say(target, "approve").pipe(Effect.result);
      return { before, asked, answer, after: yield* readNow };
    }),
  );
  expect(value.before.lane._tag).toBe("Parked");
  expect(stopOf(value.before.lane)?.mergeable).toBe(false);

  const comment = comments.at(-1)!;
  expect(comment).toMatch(/checks failed/i);
  const ask = value.asked.mover === "person" ? value.asked.ask : "";
  expect(ask).toMatch(CUT);
  expect(ask).toMatch(CLOSE);
  for (const text of [ask, comment]) expect(text).not.toMatch(AS_IS);
  const choices = value.asked.mover === "person" ? value.asked.say : [];
  expect(choices.length).toBeGreaterThan(0);
  expect(choices.filter((c) => /^(cirak )?approve\b/.test(c))).toEqual([]);

  expect(value.answer._tag).toBe("Failure");
  expect(value.after.events).toHaveLength(value.before.events.length);
  expect(value.after.lane).toEqual(value.before.lane);
});

it("p5: plain resume at a review stop is refused with the choices named, and the lane stays", async () => {
  const { value } = await run(
    Effect.gen(function* () {
      const before = yield* reach(reviewStop());
      const answer = yield* say(target, "resume").pipe(Effect.result);
      return { before, answer, after: yield* readNow };
    }),
  );
  expect(value.before.lane._tag).toBe("Parked");
  expect(value.answer._tag).toBe("Failure");
  const why = value.answer._tag === "Failure" ? String((value.answer.failure as { readonly why?: string }).why) : "";
  expect(why).toMatch(AS_IS);
  expect(why).toMatch(CUT);
  expect(why).toMatch(CLOSE);
  expect(value.after.events).toHaveLength(value.before.events.length);
  expect(value.after.lane).toEqual(value.before.lane);
});

it("p6: cutting the scope gives one fix round with the owner's note, and the next review judges only the line left", async () => {
  const note = "Leave the basket total for another issue";
  const { value } = await run(
    Effect.gen(function* () {
      yield* reach(reviewStop());
      const fixing = yield* say(target, { cut: note, drop: ["c1"] });
      const asked = yield* next(target);
      let kept = yield* readNow;
      for (const event of [{ _tag: "Fixed" }, { _tag: "ChecksPassed", sha: C }] satisfies ReadonlyArray<Event>) kept = yield* move(target, kept, event);
      const reviewing = kept.lane;
      const again = yield* move(target, kept, { _tag: "ReviewFailed", sha: C, findings: [TYPO], breaks: [false] });
      return { fixing, asked, reviewing, again: again.lane };
    }),
  );
  expect(value.fixing._tag).toBe("Fix");
  expect(value.asked.mover === "agent" ? value.asked.brief : "").toContain(note);

  const lane = value.reviewing;
  if (lane._tag !== "Review") throw new Error(`expected a review, not ${lane._tag}`);
  expect(judgedIds(lane.brief, lane.task)).toEqual(["c2"]);

  // One round only: a review that still fails stops the lane again.
  expect(value.again._tag).toBe("Parked");
  expect(stopOf(value.again)).toBeDefined();
});
