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
const SHA2 = "b".repeat(40);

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

const run = <A>(effect: Effect.Effect<A, unknown, Store | Forge>) => {
  const posted: Array<Posted> = [];
  const logger = Logger.make(() => {});
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([logger]));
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

const toBuild: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["the parser keeps every line", "the label follows the step"] },
  { _tag: "Planned", plan: "the plan" },
  { _tag: "PlanApproved" },
];
const reviewWithPr: ReadonlyArray<Event> = [...toBuild, { _tag: "Built", pr: 12 }, { _tag: "ChecksPassed", sha: SHA }];
/** An exam lane in ExamReview whose rule changes are exam PR #20. */
const examReview: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["it works"] },
  { _tag: "Planned", plan: "the plan", exam: [{ path: "AGENTS.md", change: "add a rule", why: "the owner asked" }] },
  { _tag: "PlanApproved" },
  { _tag: "ExamLanded", pr: 20, sha: SHA, files: ["AGENTS.md"] },
];
/** The same exam lane, reviewed and waiting for the owner (AwaitExamOk). */
const awaitExamOk: ReadonlyArray<Event> = [...examReview, { _tag: "ExamReviewed", sha: SHA }];

const on = (posted: ReadonlyArray<Posted>, n: number) => posted.filter((p) => p.n === n);

describe("review results on the PR: the review's third findings", () => {
  it("p1: an owner's note-only redo at AwaitExamOk, worded like a review's findings, stays in full on the issue", async () => {
    const note = "a review of the rule changes found:\n- make the rule shorter";
    const event = { _tag: "ExamRedo", note } as Event;
    const { posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(awaitExamOk);
        return yield* move(t, kept, event);
      }),
    );
    expect(on(posted, 20)).toHaveLength(0);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.n).toBe(ISSUE);
    expect(posted[0]!.body).toContain("make the rule shorter");
  });

  it("p2: a note-only exam review redo with a bullet inside a finding never claims 3 findings on the issue", async () => {
    const note =
      "a review of the rule changes found:\n- The rule is ambiguous. For example:\n- an example inside that finding\n- The rule lacks a fallback";
    const event = { _tag: "ExamRedo", note } as Event;
    const { posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(examReview);
        return yield* move(t, kept, event);
      }),
    );
    const onIssue = on(posted, ISSUE);
    expect(onIssue).toHaveLength(1);
    const line = onIssue[0]!.body;
    expect(line).not.toMatch(/\b3 findings\b/);
    for (const m of line.matchAll(/\b(\d+) findings?\b/g)) expect(m[1]).toBe("2");
    const onPr = on(posted, 20);
    if (onPr.length > 0) expect(line).toMatch(/\b2 findings\b/);
    const all = posted.map((p) => p.body).join("\n");
    for (const part of ["The rule is ambiguous", "an example inside that finding", "The rule lacks a fallback"]) expect(all).toContain(part);
  });

  it("p3: the PR comment of a failed review keeps every one of several new done-when lines", async () => {
    const found = ["the PR comment keeps every grade it was given", "the issue line links to the PR comment"];
    const event = { _tag: "ReviewFailed", sha: SHA, findings: ["the label is never set"], found } as unknown as Event;
    const { posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(reviewWithPr);
        return yield* move(t, kept, event);
      }),
    );
    const onPr = on(posted, 12);
    expect(onPr).toHaveLength(1);
    for (const f of found) expect(onPr[0]!.body).toContain(f);
  });

  it("p5: a carried review's one issue comment names the old head, the new head and that it was carried", async () => {
    const carried: Event = { _tag: "ReviewPassed", sha: SHA2, carried: SHA };
    const { posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach([...toBuild, { _tag: "Built", pr: 12 }, { _tag: "ChecksPassed", sha: SHA2 }]);
        return yield* move(t, kept, carried);
      }),
    );
    expect(on(posted, 12)).toHaveLength(0);
    const onIssue = on(posted, ISSUE);
    expect(onIssue).toHaveLength(1);
    const body = onIssue[0]!.body;
    expect(body).toContain("aaaaaaa");
    expect(body).toContain("bbbbbbb");
    expect(body).toMatch(/carri/i);
  });
});
