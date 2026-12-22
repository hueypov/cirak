import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { commentOf, move, type Target } from "./work.ts";

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const SHA = "a".repeat(40);

const configOf = (over: { rounds?: number } = {}) =>
  ({
    rounds: over.rounds ?? 3,
    ship: { ask: false },
    tests: { run: null },
    mutation: { on: false },
    checks: [],
  }) as unknown as Config;
const targetOf = (config: Config): Target => ({ repo, issue: ISSUE, root: "/nowhere", config });
const t = targetOf(configOf());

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

const reach = (events: ReadonlyArray<Event>, config: Config = t.config) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const rules = rulesOf(config);
    let kept: Kept = yield* store.read(repo, ISSUE, rules);
    for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e, rules);
    return kept;
  });

const C1 = "the parser keeps every line";
const C2 = "the label follows the step";
const toBuild: ReadonlyArray<Event> = [{ _tag: "Triaged", doneWhen: [C1, C2] }, { _tag: "Planned", plan: "the plan" }, { _tag: "PlanApproved" }];
const reviewWithPr: ReadonlyArray<Event> = [...toBuild, { _tag: "Built", pr: 12 }, { _tag: "ChecksPassed", sha: SHA }];
const examReview: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["it works"] },
  { _tag: "Planned", plan: "the plan", exam: [{ path: "AGENTS.md", change: "add a rule", why: "the owner asked" }] },
  { _tag: "PlanApproved" },
  { _tag: "ExamLanded", pr: 20, sha: SHA, files: ["AGENTS.md"] },
];
const failed = (findings: ReadonlyArray<string>) => ({ _tag: "ReviewFailed", sha: SHA, findings }) as unknown as Event;
const on = (posted: ReadonlyArray<Posted>, n: number) => posted.filter((p) => p.n === n);

describe("review on the PR: grades, rounds, parked and exam findings", () => {
  it("a failed review's grades each show their own criterion's words", async () => {
    const { value: kept } = await run(reach(reviewWithPr));
    const event = {
      _tag: "ReviewFailed",
      sha: SHA,
      findings: ["the label is never set"],
      rows: [
        { id: "c1", version: 1, grade: "pass" },
        { id: "c2", version: 1, grade: "fail" },
      ],
    } as unknown as Event;
    const lines = commentOf(event, kept.lane).split("\n");
    expect(lines).toContain(`- c1 v1 pass: ${C1}`);
    expect(lines).toContain(`- c2 v1 fail: ${C2}`);
  });

  it("a passed review's judged grades each show their own criterion's words, one per line", async () => {
    const { value: kept } = await run(reach(reviewWithPr));
    const event = {
      _tag: "ReviewPassed",
      sha: SHA,
      judged: [
        { id: "c1", version: 1 },
        { id: "c2", version: 1 },
      ],
    } as unknown as Event;
    const lines = commentOf(event, kept.lane).split("\n");
    expect(lines).toContain(`- c1 v1: ${C1}`);
    expect(lines).toContain(`- c2 v1: ${C2}`);
  });

  it("a passed review in a fix round keeps its last numbered advice line whole", async () => {
    const { value: kept } = await run(reach([...reviewWithPr, failed(["the label is never set"])]));
    const event = { _tag: "ReviewPassed", sha: SHA, advice: ["name the flag", "split the parser"] } as unknown as Event;
    const lines = commentOf(event, kept.lane).split("\n");
    expect(lines).toContain("1. name the flag");
    expect(lines).toContain("2. split the parser");
  });

  it("a failed review that parks the lane asks the owner to choose in the PR comment", async () => {
    const config = configOf({ rounds: 0 });
    const { value, posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(reviewWithPr, config);
        return yield* move(targetOf(config), kept, failed(["the label is never set"]));
      }),
    );
    expect(value.lane._tag).toBe("Parked");
    const onPr = on(posted, 12);
    expect(onPr).toHaveLength(1);
    expect(onPr[0]!.body).toContain("**merge as it is**");
    expect(onPr[0]!.body).toContain("**cut the scope**");
    expect(onPr[0]!.body).not.toContain("**resume**");
  });

  it("the issue's short line for a failed review going into a fix round stays one line", async () => {
    const { value, posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(reviewWithPr);
        return yield* move(t, kept, failed(["one", "two", "three"]));
      }),
    );
    expect((value.lane as { readonly round?: number }).round ?? 0).toBeGreaterThan(0);
    const onIssue = on(posted, ISSUE);
    expect(onIssue).toHaveLength(1);
    expect(onIssue[0]!.body).toMatch(/3 findings/);
    expect(onIssue[0]!.body).not.toContain("\n");
  });

  it("a review-made exam redo with stored findings goes on the exam PR whatever its note says", async () => {
    const redo = { _tag: "ExamRedo", note: "the wording is too broad", findings: ["the wording is too broad"] } as unknown as Event;
    const { posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(examReview);
        return yield* move(t, kept, redo);
      }),
    );
    expect(on(posted, 20)).toHaveLength(1);
    const onIssue = on(posted, ISSUE);
    expect(onIssue).toHaveLength(1);
    expect(onIssue[0]!.body).toContain("#20");
    expect(onIssue[0]!.body).not.toContain("the wording is too broad");
  });

  it("an exam redo note's finding count uses stored findings, not nested note lines", async () => {
    const findings = ["the rule is long\nand hard to read", "the rule has no example"] as const;
    const redo = {
      _tag: "ExamRedo",
      note: `a review of the rule changes found:\n${findings.map((f) => `- ${f.replace(/\n/g, "\n  ")}`).join("\n")}`,
      findings,
    } as unknown as Event;
    const { posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(examReview);
        return yield* move(t, kept, redo);
      }),
    );
    expect(on(posted, 20)).toHaveLength(1);
    const onIssue = on(posted, ISSUE);
    expect(onIssue).toHaveLength(1);
    expect(onIssue[0]!.body).toMatch(/\b2 findings\b/);
  });
});
