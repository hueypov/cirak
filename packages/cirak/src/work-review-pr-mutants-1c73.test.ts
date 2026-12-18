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
const config = { rounds: 3, ship: { ask: false }, tests: { run: null }, mutation: { on: false } } as unknown as Config;
const rules = rulesOf(config);
const t: Target = { repo, issue: ISSUE, root: "/nowhere", config };
const SHA = "a".repeat(40);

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

const run = <A>(effect: Effect.Effect<A, unknown, Store | Forge>) => {
  const posted: Array<Posted> = [];
  const logger = Logger.make(() => {});
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([logger]));
  return Effect.runPromise(
    effect.pipe(Effect.provideService(Forge, fakeForge(posted)), Effect.provide(layer)) as Effect.Effect<A, unknown, never>,
  ).then((value) => ({ value, posted }));
};

const moveAfter = (lane: ReadonlyArray<Event>, event: Event) =>
  Effect.gen(function* () {
    const store = yield* Store;
    let kept: Kept = yield* store.read(repo, ISSUE, rules);
    for (const e of lane) kept = yield* store.append(repo, ISSUE, kept, e, rules);
    return yield* move(t, kept, event);
  });

const reviewWithPr: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["it works"] },
  { _tag: "Planned", plan: "the plan" },
  { _tag: "PlanApproved" },
  { _tag: "Built", pr: 12 },
  { _tag: "ChecksPassed", sha: SHA },
];

describe("the full review comment on the PR", () => {
  it("a first review (no fix round yet) posts its full comment on the PR with no fix round mark", async () => {
    const { posted } = await run(moveAfter(reviewWithPr, { _tag: "ReviewPassed", sha: SHA }));
    const onPr = posted.filter((p) => p.n === 12);
    expect(onPr).toHaveLength(1);
    expect(onPr[0]!.body).toBe("**çırak** · Review passed at aaaaaaa.");
  });

  it("a passed review's grades list each judged line on its own row, with the line's words only when the brief has them", async () => {
    const passed = { _tag: "ReviewPassed", sha: SHA, judged: [{ id: "c1", version: 1 }, { id: "c9", version: 1 }] } as unknown as Event;
    const { posted } = await run(moveAfter(reviewWithPr, passed));
    const onPr = posted.filter((p) => p.n === 12);
    expect(onPr).toHaveLength(1);
    expect(onPr[0]!.body).toBe("**çırak** · Review passed at aaaaaaa.\n\nGrades:\n- c1 v1: it works\n- c9 v1");
  });

  it("a failed review's new done-when lines go on the PR, one per row", async () => {
    const failed = { _tag: "ReviewFailed", sha: SHA, findings: ["a"], found: ["x is missing", "y is missing"] } as unknown as Event;
    const { posted } = await run(moveAfter(reviewWithPr, failed));
    const onPr = posted.filter((p) => p.n === 12);
    expect(onPr).toHaveLength(1);
    expect(onPr[0]!.body).toContain("New done-when lines from findings no line covered:\n- x is missing\n- y is missing");
  });
});
