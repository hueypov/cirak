import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Fiber, Layer, Logger } from "effect";
import { expect, it } from "vitest";
import type { Config } from "./config.ts";
import { rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { move, say, type Target } from "./work.ts";

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const SHA = "a".repeat(40);
const config = { rounds: 3, ship: { ask: false }, tests: { run: null }, mutation: { on: false }, checks: [] } as unknown as Config;
const t: Target = { repo, issue: ISSUE, root: "/nowhere", config };

type Posted = { readonly n: number; readonly body: string; readonly url: string };

const fakeForge = (posted: Array<Posted>, hold: (n: number) => Promise<void> | null) => {
  let id = 1000;
  const no = () => Effect.die("not used in this test");
  const record = (n: number, body: string) => {
    id += 1;
    const url = `https://github.com/acme/web/pull/${n}#issuecomment-${id}`;
    posted.push({ n, body, url });
    return { url };
  };
  return Forge.of({
    canonical: no,
    defaultBranch: no,
    openPr: no,
    prFor: no,
    issue: no,
    issues: no,
    comment: (_repo: Repo, n: number, body: string) => {
      const wait = hold(n);
      return wait === null ? Effect.sync(() => record(n, body)) : Effect.promise(() => wait).pipe(Effect.map(() => record(n, body)));
    },
    closeIssue: no,
    setLabel: () => Effect.void,
    pr: no,
    login: no,
    reviews: no,
    checkRuns: no,
    merge: no,
  } as unknown as Forge["Service"]);
};

const run = <A>(effect: Effect.Effect<A, unknown, Store | Forge>, hold: (n: number) => Promise<void> | null) => {
  const posted: Array<Posted> = [];
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
  return Effect.runPromise(
    effect.pipe(Effect.provideService(Forge, fakeForge(posted, hold)), Effect.provide(layer)) as Effect.Effect<A, unknown, never>,
  ).then((value) => ({ value, posted }));
};

const reach = (events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const rules = rulesOf(config);
    let kept: Kept = yield* store.read(repo, ISSUE, rules);
    for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e, rules);
    return kept;
  });

const examReview: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["it works"] },
  { _tag: "Planned", plan: "the plan", exam: [{ path: "AGENTS.md", change: "add a rule", why: "the owner asked" }] },
  { _tag: "PlanApproved" },
  { _tag: "ExamLanded", pr: 20, sha: SHA, files: ["AGENTS.md"] },
];
const flush = Effect.promise(() => new Promise<void>((r) => setImmediate(r)));

it("p5: an approval interrupted while it waits its comment turn does not block a later owner close from posting", async () => {
  let called!: () => void;
  const calledP = new Promise<void>((r) => (called = r));
  let release!: () => void;
  const releaseP = new Promise<void>((r) => (release = r));
  let held = false;
  const hold = (n: number) => {
    if (n !== 20 || held) return null;
    held = true;
    called();
    return releaseP;
  };
  const why = "the owner stops this lane here";
  const { value } = await run(
    Effect.gen(function* () {
      const kept = yield* reach(examReview);
      const review = yield* Effect.forkChild(move(t, kept, { _tag: "ExamReviewed", sha: SHA }));
      yield* Effect.promise(() => calledP);
      const approve = yield* Effect.forkChild(say(t, "approve"));
      for (let i = 0; i < 20; i++) yield* flush;
      yield* Fiber.interrupt(approve);
      release();
      yield* Fiber.join(review);
      const close = yield* Effect.forkChild(say(t, { close: why, keepIssue: true }));
      for (let i = 0; i < 50; i++) yield* flush;
      yield* Fiber.interrupt(close);
      return null;
    }).pipe(Effect.flatMap(() => Effect.succeed(true))),
    hold,
  ).then(({ posted }) => ({ value: posted.some((p) => p.n === ISSUE && p.body.includes(why)) }));
  expect(value).toBe(true);
});
