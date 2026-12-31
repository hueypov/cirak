import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { move, type Target } from "./work.ts";

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const SHA = "a".repeat(40);

const config = {
  rounds: 3,
  ship: { ask: false },
  tests: { run: null },
  mutation: { on: false },
  checks: [],
} as unknown as Config;
const t: Target = { repo, issue: ISSUE, root: "/nowhere", config };

type Posted = { readonly n: number; readonly body: string; readonly url: string };

const fakeForge = (posted: Array<Posted>) => {
  let id = 1000;
  const no = () => Effect.die("not used in this test");
  return Forge.of({
    canonical: no,
    defaultBranch: no,
    openPr: no,
    prFor: no,
    issue: no,
    issues: no,
    comment: (_repo: Repo, n: number, body: string) => {
      id += 1;
      const url = `https://github.com/acme/web/pull/${n}#issuecomment-${id}`;
      posted.push({ n, body, url });
      return Effect.succeed({ url });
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

const storeLayer = () => testLayer.pipe(Layer.provide(MemoryLedger.layer()));
const quiet = Logger.layer([Logger.make(() => {})]);

const run = <A>(effect: Effect.Effect<A, unknown, Store | Forge>) => {
  const posted: Array<Posted> = [];
  const layer = Layer.mergeAll(storeLayer(), quiet);
  return Effect.runPromise(
    effect.pipe(Effect.provideService(Forge, fakeForge(posted)), Effect.provide(layer)) as Effect.Effect<A, unknown, never>,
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

const withPr: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["the parser keeps every line", "the label follows the step"] } as unknown as Event,
  { _tag: "Planned", plan: "the plan" } as unknown as Event,
  { _tag: "PlanApproved" } as unknown as Event,
  { _tag: "Built", pr: 12 } as Event,
  { _tag: "ChecksPassed", sha: SHA } as Event,
];

describe("review on the PR: round 8 findings", () => {
  it("p3: a passed review with disputes on PR #12 leaves a linked issue line, and the questioned decision in neither comment", async () => {
    const dispute = "the owner chose a queue, but one call in order is enough";
    const event = { _tag: "ReviewPassed", sha: SHA, disputes: [dispute] } as unknown as Event;
    const { value, posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(withPr);
        return yield* move(t, kept, event);
      }),
    );
    expect(value.lane._tag).toBe("AwaitDecision");
    const onPr = posted.filter((p) => p.n === 12);
    const onIssue = posted.filter((p) => p.n === ISSUE);
    expect(onPr).toHaveLength(1);
    expect(onIssue).toHaveLength(1);
    const linked = onIssue[0]!.body.split("\n").find((line) => line.includes(onPr[0]!.url));
    expect(linked).toMatch(/review passed/i);
    for (const { body } of [...onPr, ...onIssue]) {
      expect(body).not.toContain(dispute);
      expect(body).not.toMatch(/needs you|decision/i);
    }
  });
});
