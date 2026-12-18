import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event, Lane } from "./lane.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { commentOf, move, say, type Target } from "./work.ts";

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);

const configOf = (over: { rounds?: number; testsFirst?: boolean } = {}) =>
  ({
    rounds: over.rounds ?? 3,
    ship: { ask: false },
    tests: { run: over.testsFirst ? "pnpm test" : null },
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

const toBuild: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["the parser keeps every line", "the label follows the step"] },
  { _tag: "Planned", plan: "the plan" },
  { _tag: "PlanApproved" },
];
const reviewWithPr: ReadonlyArray<Event> = [...toBuild, { _tag: "Built", pr: 12 }, { _tag: "ChecksPassed", sha: SHA }];
const examReview: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["it works"] },
  { _tag: "Planned", plan: "the plan", exam: [{ path: "AGENTS.md", change: "add a rule", why: "the owner asked" }] },
  { _tag: "PlanApproved" },
  { _tag: "ExamLanded", pr: 20, sha: SHA, files: ["AGENTS.md"] },
];

const on = (posted: ReadonlyArray<Posted>, n: number) => posted.filter((p) => p.n === n);
const rows = [
  { id: "c1", version: 1, grade: "pass" },
  { id: "c2", version: 1, grade: "fail" },
];
const gradeLine = (body: string, id: string, grade: string, other: string) =>
  body.split("\n").some((l) => new RegExp(`\\b${id}\\b`).test(l) && new RegExp(`\\b${grade}\\b`).test(l) && !new RegExp(`\\b${other}\\b`).test(l));

describe("review results on the PR: the review's second findings", () => {
  it("p1: the PR comment shows every stored grade when the failed review leads to TestFindings, Parked or AwaitDecision", async () => {
    const failed = { _tag: "ReviewFailed", sha: SHA, findings: ["the label is never set"], rows } as unknown as Event;
    const cases: ReadonlyArray<{ readonly name: string; readonly config: Config; readonly event: Event }> = [
      { name: "TestFindings", config: configOf({ testsFirst: true }), event: failed },
      { name: "Parked", config: configOf({ rounds: 0 }), event: failed },
      { name: "AwaitDecision", config: configOf(), event: { ...failed, disputes: ["the owner chose a flag; the review says a setting fits better"] } as Event },
    ];
    for (const c of cases) {
      const { posted } = await run(
        Effect.gen(function* () {
          const kept = yield* reach(reviewWithPr, c.config);
          return yield* move(targetOf(c.config), kept, c.event);
        }),
      );
      const onPr = on(posted, 12);
      expect(onPr, c.name).toHaveLength(1);
      const body = onPr[0]!.body;
      expect(gradeLine(body, "c1", "pass", "fail"), `${c.name}: c1 graded pass`).toBe(true);
      expect(gradeLine(body, "c2", "fail", "pass"), `${c.name}: c2 graded fail`).toBe(true);
    }
  });

  it("p2: a carried review on a lane with PR #12 leaves one full carry notice on the issue and nothing on the PR", async () => {
    const carried: Event = { _tag: "ReviewPassed", sha: SHA2, carried: SHA };
    const { value, posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach([...toBuild, { _tag: "Built", pr: 12 }, { _tag: "ChecksPassed", sha: SHA2 }]);
        return yield* move(t, kept, carried);
      }),
    );
    expect(on(posted, 12)).toHaveLength(0);
    const onIssue = on(posted, ISSUE);
    expect(onIssue).toHaveLength(1);
    expect(onIssue[0]!.body).toBe(commentOf(carried, value.lane));
  });

  it("p6: an owner's changes worded exactly like a review's findings stay in full on the issue", async () => {
    const note = "a review of the rule changes found:\n- make the rule shorter";
    const { posted } = await run(
      Effect.gen(function* () {
        yield* reach([...examReview, { _tag: "ExamReviewed", sha: SHA }]);
        return yield* say(t, { changes: note });
      }),
    );
    expect(on(posted, 20)).toHaveLength(0);
    const onIssue = on(posted, ISSUE);
    expect(onIssue).toHaveLength(1);
    expect(onIssue[0]!.body).toContain("make the rule shorter");
  });

  it("p8: the issue line's #12 link targets the returned PR comment URL and its count follows the review", async () => {
    for (const fs of [["the parser drops the last line", "the label is never set"], ["one", "two", "three", "four"]]) {
      const { posted } = await run(
        Effect.gen(function* () {
          const kept = yield* reach(reviewWithPr);
          return yield* move(t, kept, { _tag: "ReviewFailed", sha: SHA, findings: fs } as unknown as Event);
        }),
      );
      const onPr = on(posted, 12);
      const onIssue = on(posted, ISSUE);
      expect(onPr).toHaveLength(1);
      expect(onIssue).toHaveLength(1);
      const url = onPr[0]!.url;
      const line = onIssue[0]!.body;
      const links = [...line.matchAll(/\[([^\]]*)\]\(([^)\s]*)\)/g)];
      expect(links.length, `${fs.length} findings`).toBeGreaterThan(0);
      for (const l of links) expect(l[2], `${fs.length} findings`).toBe(url);
      expect(links.some((l) => l[1] === "#12"), `${fs.length} findings`).toBe(true);
      expect(line).toMatch(new RegExp(`\\b${fs.length} findings\\b`));
    }
  });

  it("p9: the PR comment keeps each grade's value and the new done-when lines of a failed review", async () => {
    const found = "the PR comment keeps every grade it was given";
    const event = { _tag: "ReviewFailed", sha: SHA, findings: ["the label is never set"], rows, found: [found] } as unknown as Event;
    const { posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(reviewWithPr);
        return yield* move(t, kept, event);
      }),
    );
    const onPr = on(posted, 12);
    expect(onPr).toHaveLength(1);
    const body = onPr[0]!.body;
    expect(gradeLine(body, "c1", "pass", "fail")).toBe(true);
    expect(gradeLine(body, "c2", "fail", "pass")).toBe(true);
    expect(gradeLine(body, "c1", "fail", "pass")).toBe(false);
    expect(gradeLine(body, "c2", "pass", "fail")).toBe(false);
    expect(body).toContain(found);
  });

  it("p10: a Fixed comment with a summary keeps its fix-round suffix on the summary's last line", async () => {
    const { value: lane } = await run(
      Effect.gen(function* () {
        const kept = yield* reach([...reviewWithPr, { _tag: "ReviewFailed", sha: SHA, findings: ["the label is never set"] }]);
        return kept.lane;
      }),
    );
    const round = (lane as Lane & { readonly round?: number }).round ?? 0;
    expect(round).toBeGreaterThan(0);
    const summary = "Moved the label call after the parse.";
    const body = commentOf({ _tag: "Fixed", summary } as Event, lane);
    expect(body.split("\n").at(-1)).toBe(`${summary} (fix round ${round})`);
  });
});
