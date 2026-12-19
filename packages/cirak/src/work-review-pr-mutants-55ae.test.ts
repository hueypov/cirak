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

const reviewWithPr: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["the parser keeps every line", "the label follows the step"] },
  { _tag: "Planned", plan: "the plan" },
  { _tag: "PlanApproved" },
  { _tag: "Built", pr: 12 },
  { _tag: "ChecksPassed", sha: SHA },
];
const examReview: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["it works"] },
  { _tag: "Planned", plan: "the plan", exam: [{ path: "AGENTS.md", change: "add a rule", why: "the owner asked" }] },
  { _tag: "PlanApproved" },
  { _tag: "ExamLanded", pr: 20, sha: SHA, files: ["AGENTS.md"] },
];

const on = (posted: ReadonlyArray<Posted>, n: number) => posted.filter((p) => p.n === n);

describe("review results on the PR: mutants at 55aebee", () => {
  it("p1: a stored grade for a criterion the brief no longer lists shows only its id, version and grade on the PR", async () => {
    const event = { _tag: "ReviewFailed", sha: SHA, findings: ["the label is never set"], rows: [{ id: "c9", version: 1, grade: "fail" }] } as unknown as Event;
    const { posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(reviewWithPr);
        return yield* move(t, kept, event);
      }),
    );
    const onPr = on(posted, 12);
    expect(onPr).toHaveLength(1);
    const lines = onPr[0]!.body.split("\n").filter((l) => /\bc9\b/.test(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]!).toMatch(/\bfail\b/);
    expect(lines[0]!.replace(/c9|v1|fail|[-\s:]/g, "")).toBe("");
  });

  it("p7: a checks-made ExamRedo on the exam PR is not a review, so it stays in full on the issue", async () => {
    const note = "the checks failed on the rule changes:\nlint: 2 errors in AGENTS.md";
    const { posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(examReview);
        return yield* move(t, kept, { _tag: "ExamRedo", note } as Event);
      }),
    );
    expect(on(posted, 20)).toHaveLength(0);
    const onIssue = on(posted, ISSUE);
    expect(onIssue).toHaveLength(1);
    expect(onIssue[0]!.body).toContain("lint: 2 errors in AGENTS.md");
  });
});
