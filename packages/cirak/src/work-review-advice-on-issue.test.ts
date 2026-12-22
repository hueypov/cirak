import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer } from "effect";
import { expect, it } from "vitest";
import { type Config, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { move, type Target } from "./work.ts";

// The owner reads the issue, so a passed review's advice is listed there, with a PR open or not (issue #93).

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 93;
const config = { rounds: 3, ship: { ask: false }, tests: { run: null }, mutation: { on: false } } as unknown as Config;
const rules = rulesOf(config);
const target: Target = { repo, issue: ISSUE, root: "/nowhere", config };
const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);

type Posted = { readonly n: number; readonly body: string };

/** A fake GitHub that keeps every comment on the issue and the PR. */
const fakeForge = (posted: Array<Posted>) => {
  const no = () => Effect.die("not used in this test");
  return Forge.of({
    canonical: no,
    defaultBranch: no,
    openPr: no,
    prFor: no,
    issue: no,
    issues: no,
    comment: (_repo: Repo, n: number, body: string) =>
      Effect.sync(() => {
        posted.push({ n, body });
        return { url: `https://github.com/acme/web/issues/${n}#issuecomment-${posted.length}` };
      }),
    closeIssue: no,
    setLabel: () => Effect.void,
    pr: no,
    login: no,
    reviews: no,
    checkRuns: no,
    merge: no,
  } as unknown as Forge["Service"]);
};

/** Keeps `before` with no comments, then moves the lane by `event`. Answers the comments that move left. */
const commentsOf = async (before: ReadonlyArray<Event>, event: Event): Promise<ReadonlyArray<Posted>> => {
  const posted: Array<Posted> = [];
  const effect = Effect.gen(function* () {
    const store = yield* Store;
    let kept: Kept = yield* store.read(repo, ISSUE, rules);
    for (const e of before) kept = yield* store.append(repo, ISSUE, kept, e, rules);
    yield* move(target, kept, event);
  });
  await Effect.runPromise(
    effect.pipe(Effect.provideService(Forge, fakeForge(posted)), Effect.provide(testLayer.pipe(Layer.provide(MemoryLedger.layer())))) as Effect.Effect<
      void,
      unknown,
      never
    >,
  );
  return posted;
};

const planned: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["it works"] },
  { _tag: "Planned", plan: "the plan" },
  { _tag: "PlanApproved" },
];
const oldAdvice = "an earlier review's advice about names";

it("p6: a passed review's advice is listed once on the issue, numbered from 1 in the review's order, with a PR open or not", async () => {
  const advice = ["[tests-prove-it] the test could be stricter", "split the long function", "handle a rare timing case"];
  const lanes: ReadonlyArray<{ readonly name: string; readonly before: ReadonlyArray<Event> }> = [
    { name: "no PR", before: [...planned, { _tag: "Built" }, { _tag: "ChecksPassed", sha: SHA2 }] },
    {
      name: "PR #12, after one failed review and its fix",
      before: [
        ...planned,
        { _tag: "Built", pr: 12 },
        { _tag: "ChecksPassed", sha: SHA },
        { _tag: "ReviewFailed", sha: SHA, findings: ["a second start crashes"], advice: [oldAdvice] },
        { _tag: "Fixed" },
        { _tag: "ChecksPassed", sha: SHA2 },
      ],
    },
  ];
  for (const { name, before } of lanes) {
    const posted = await commentsOf(before, { _tag: "ReviewPassed", sha: SHA2, advice });
    const onIssue = posted.filter((p) => p.n === ISSUE);
    expect(onIssue, name).toHaveLength(1);
    const body = onIssue[0]!.body;
    const listed = body.split("\n").filter((line) => /^\d+\. /.test(line));
    expect(listed, name).toEqual(advice.map((text, i) => `${i + 1}. ${text}`));
    for (const text of advice) expect(body.split(text), name).toHaveLength(2);
    expect(body, name).not.toContain(oldAdvice);
  }
});
