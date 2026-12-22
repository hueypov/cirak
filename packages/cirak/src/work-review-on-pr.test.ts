import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { rulesOf } from "./config.ts";
import { Forge, ForgeError, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { commentOf, move, type Target } from "./work.ts";

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const config = { rounds: 3, ship: { ask: false }, tests: { run: null }, mutation: { on: false } } as unknown as Config;
const rules = rulesOf(config);
const t: Target = { repo, issue: ISSUE, root: "/nowhere", config };
const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);

type Posted = { readonly n: number; readonly body: string; readonly url: string };
type Logged = { readonly level: string; readonly text: string };

/** A fake GitHub that records each comment's number and body, and fails the comments on `failOn`. */
const fakeForge = (posted: Array<Posted>, failOn: ReadonlyArray<number>) => {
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
      if (failOn.includes(n)) return Effect.fail(new ForgeError({ operation: "comment", why: "GitHub failed (502)" }));
      // Record only when the effect runs, so a test fails if the caller builds the post but never yields it.
      return Effect.sync(() => {
        id += 1;
        const url = `https://github.com/acme/web/pull/${n}#issuecomment-${id}`;
        posted.push({ n, body, url });
        return { url };
      });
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

const run = <A>(effect: Effect.Effect<A, unknown, Store | Forge>, failOn: ReadonlyArray<number> = []) => {
  const posted: Array<Posted> = [];
  const logs: Array<Logged> = [];
  const logger = Logger.make((o: { readonly logLevel: unknown; readonly message: unknown }) => {
    logs.push({ level: String(o.logLevel), text: typeof o.message === "string" ? o.message : JSON.stringify(o.message) });
  });
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([logger]));
  return Effect.runPromise(
    effect.pipe(Effect.provideService(Forge, fakeForge(posted, failOn)), Effect.provide(layer)) as Effect.Effect<A, unknown, never>,
  ).then((value) => ({ value, posted, logs }));
};

/** Keeps events straight on the store, with no comments, to reach a lane. */
const reach = (events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    let kept: Kept = yield* store.read(repo, ISSUE, rules);
    for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e, rules);
    return kept;
  });

const toBuild: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["it works"] },
  { _tag: "Planned", plan: "the plan" },
  { _tag: "PlanApproved" },
];
/** A lane in Review whose work has PR #12. */
const reviewWithPr: ReadonlyArray<Event> = [...toBuild, { _tag: "Built", pr: 12 }, { _tag: "ChecksPassed", sha: SHA }];
/** A lane in Review whose work has no PR yet. */
const reviewNoPr: ReadonlyArray<Event> = [...toBuild, { _tag: "Built" }, { _tag: "ChecksPassed", sha: SHA }];
/** An exam lane in ExamReview whose rule changes are exam PR #20. */
const examReview: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["it works"] },
  { _tag: "Planned", plan: "the plan", exam: [{ path: "AGENTS.md", change: "add a rule", why: "the owner asked" }] },
  { _tag: "PlanApproved" },
  { _tag: "ExamLanded", pr: 20, sha: SHA, files: ["AGENTS.md"] },
];

const findings = ["the parser drops the last line", "the label is never set", "no test covers the empty case"] as const;
const failed: Event = { _tag: "ReviewFailed", sha: SHA, findings: [...findings], advice: ["name the helper better"] };

const moveOnce = (lane: ReadonlyArray<Event>, event: Event) =>
  Effect.gen(function* () {
    const kept = yield* reach(lane);
    const next = yield* move(t, kept, event);
    return { full: commentOf(event, next.lane), next };
  });

describe("review results go on the PR", () => {
  it("p1: a failed review on a lane with PR #12 posts its full comment on PR #12, and no issue comment holds the findings", async () => {
    const { value, posted } = await run(moveOnce(reviewWithPr, failed));
    const onPr = posted.filter((p) => p.n === 12);
    expect(onPr).toHaveLength(1);
    expect(onPr[0]!.body).toBe(value.full);
    for (const f of findings) expect(onPr[0]!.body).toContain(f);
    for (const c of posted.filter((p) => p.n === ISSUE)) for (const f of findings) expect(c.body).not.toContain(f);
  });

  it("p2: the issue gets one short line saying the review failed at aaaaaaa with 3 findings, linking to the PR comment", async () => {
    const { posted } = await run(moveOnce(reviewWithPr, failed));
    const onPr = posted.filter((p) => p.n === 12);
    const onIssue = posted.filter((p) => p.n === ISSUE);
    expect(onPr).toHaveLength(1);
    expect(onIssue).toHaveLength(1);
    const line = onIssue[0]!.body;
    expect(line).toMatch(/fail/i);
    expect(line).toContain("aaaaaaa");
    expect(line).toMatch(/\b3\b/);
    expect(line).toContain(onPr[0]!.url);
  });

  it("p3: a passed review with 2 pieces of advice goes in full on PR #12, with a passed line on the issue that links to it and lists the advice", async () => {
    const advice = ["split the long function", "rename the flag"];
    const passed: Event = { _tag: "ReviewPassed", sha: SHA, advice };
    const { value, posted } = await run(moveOnce(reviewWithPr, passed));
    const onPr = posted.filter((p) => p.n === 12);
    const onIssue = posted.filter((p) => p.n === ISSUE);
    expect(onPr).toHaveLength(1);
    expect(onPr[0]!.body).toBe(value.full);
    expect(onPr[0]!.body).toContain(`1. ${advice[0]}`);
    expect(onPr[0]!.body).toContain(`2. ${advice[1]}`);
    expect(onIssue).toHaveLength(1);
    expect(onIssue[0]!.body).toMatch(/pass/i);
    expect(onIssue[0]!.body).toContain(onPr[0]!.url);
    expect(onIssue[0]!.body).toContain(`\n1. ${advice[0]}\n2. ${advice[1]}`);
  });

  it("p4: checks passed, a failed review, then a fix leave three issue comments in order, the second the short review line", async () => {
    const { value, posted } = await run(
      Effect.gen(function* () {
        let kept = yield* reach([...toBuild, { _tag: "Built", pr: 12 }]);
        const checks: Event = { _tag: "ChecksPassed", sha: SHA };
        kept = yield* move(t, kept, checks);
        const afterChecks = commentOf(checks, kept.lane);
        kept = yield* move(t, kept, failed);
        const fullReview = commentOf(failed, kept.lane);
        const fixed: Event = { _tag: "Fixed", summary: "fixed the three findings" };
        kept = yield* move(t, kept, fixed);
        return { afterChecks, fullReview, afterFix: commentOf(fixed, kept.lane) };
      }),
    );
    const onIssue = posted.filter((p) => p.n === ISSUE);
    const onPr = posted.filter((p) => p.n === 12);
    expect(onIssue).toHaveLength(3);
    expect(onIssue[0]!.body).toBe(value.afterChecks);
    expect(onIssue[1]!.body).not.toBe(value.fullReview);
    for (const f of findings) expect(onIssue[1]!.body).not.toContain(f);
    expect(onPr).toHaveLength(1);
    expect(onIssue[1]!.body).toContain(onPr[0]!.url);
    expect(onIssue[2]!.body).toBe(value.afterFix);
  });

  it("p5: a failed review on a lane with no PR yet posts the full comment on the issue and nothing elsewhere", async () => {
    const { value, posted } = await run(moveOnce(reviewNoPr, failed));
    expect(posted.map((p) => p.n)).toEqual([ISSUE]);
    expect(posted[0]!.body).toBe(value.full);
  });

  it("p6: a passed review of the rule changes goes in full on exam PR #20, with one short line on the issue that links to it and asks for ok or changes", async () => {
    const reviewed: Event = { _tag: "ExamReviewed", sha: SHA };
    const { value, posted } = await run(moveOnce(examReview, reviewed));
    const onPr = posted.filter((p) => p.n === 20);
    const onIssue = posted.filter((p) => p.n === ISSUE);
    expect(onPr).toHaveLength(1);
    expect(onPr[0]!.body).toBe(value.full);
    expect(onIssue).toHaveLength(1);
    expect(onIssue[0]!.body).toContain(onPr[0]!.url);
    expect(onIssue[0]!.body).toMatch(/\bok\b/i);
    expect(onIssue[0]!.body).toMatch(/changes/i);
  });

  it("p7: a failed review of the rule changes sent back with 2 findings lists both on exam PR #20, with one short line on the issue linking to it", async () => {
    const examFindings = ["the rule contradicts AGENTS.md line 4", "the new rule has no example"] as const;
    const redo: Event = {
      _tag: "ExamRedo",
      note: `a review of the rule changes found:\n${examFindings.map((f) => `- ${f}`).join("\n")}`,
      findings: examFindings,
    };
    const { posted } = await run(moveOnce(examReview, redo));
    const onPr = posted.filter((p) => p.n === 20);
    const onIssue = posted.filter((p) => p.n === ISSUE);
    expect(onPr).toHaveLength(1);
    for (const f of examFindings) expect(onPr[0]!.body).toContain(f);
    expect(onIssue).toHaveLength(1);
    expect(onIssue[0]!.body).toContain(onPr[0]!.url);
    for (const f of examFindings) expect(onIssue[0]!.body).not.toContain(f);
  });

  it("p8: when GitHub fails the PR comment, the event is kept, a warning is logged, and the full review goes on the issue", async () => {
    const { value, posted, logs } = await run(
      Effect.gen(function* () {
        const out = yield* moveOnce(reviewWithPr, failed);
        const store = yield* Store;
        const after = yield* store.read(repo, ISSUE, rules);
        return { ...out, last: after.events.at(-1)?._tag };
      }),
      [12],
    );
    expect(value.last).toBe("ReviewFailed");
    expect(logs.some((l) => /warn/i.test(l.level))).toBe(true);
    const onIssue = posted.filter((p) => p.n === ISSUE);
    expect(onIssue).toHaveLength(1);
    expect(onIssue[0]!.body).toBe(value.full);
  });

  it("p9: when GitHub fails the issue comment, the event is kept and a warning is logged", async () => {
    const { value, logs } = await run(
      Effect.gen(function* () {
        const kept = yield* reach([...toBuild, { _tag: "Built", pr: 12 }]);
        yield* move(t, kept, { _tag: "ChecksPassed", sha: SHA2 });
        const store = yield* Store;
        const after = yield* store.read(repo, ISSUE, rules);
        return after.events.at(-1)?._tag;
      }),
      [ISSUE],
    );
    expect(value).toBe("ChecksPassed");
    expect(logs.some((l) => /warn/i.test(l.level))).toBe(true);
  });
});
