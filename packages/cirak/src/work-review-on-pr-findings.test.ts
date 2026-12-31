import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Fiber, Layer, Logger } from "effect";
import { describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { rulesOf } from "./config.ts";
import { Forge, ForgeError, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { commentOf, move, rate, say, type Target } from "./work.ts";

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
type Logged = { readonly level: string; readonly text: string };

/** A fake GitHub that records each comment's number, body and URL. `failOn` numbers fail; a `gate` number waits for `release`. */
const fakeForge = (
  posted: Array<Posted>,
  failOn: ReadonlyArray<number>,
  gate?: { readonly n: number; readonly called: () => void; readonly release: Promise<void> },
) => {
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
      if (failOn.includes(n)) return Effect.fail(new ForgeError({ operation: "comment", why: "GitHub failed (502)" }));
      if (gate && gate.n === n)
        return Effect.promise(async () => {
          gate.called();
          await gate.release;
        }).pipe(Effect.map(() => record(n, body)));
      return Effect.sync(() => record(n, body));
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

const run = <A>(
  effect: Effect.Effect<A, unknown, Store | Forge>,
  failOn: ReadonlyArray<number> = [],
  gate?: { readonly n: number; readonly called: () => void; readonly release: Promise<void> },
) => {
  const posted: Array<Posted> = [];
  const logs: Array<Logged> = [];
  const logger = Logger.make((o: { readonly logLevel: unknown; readonly message: unknown }) => {
    logs.push({ level: String(o.logLevel), text: typeof o.message === "string" ? o.message : JSON.stringify(o.message) });
  });
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([logger]));
  return Effect.runPromise(
    effect.pipe(Effect.provideService(Forge, fakeForge(posted, failOn, gate)), Effect.provide(layer)) as Effect.Effect<A, unknown, never>,
  ).then((value) => ({ value, posted, logs }));
};

/** Keeps events straight on the store, with no comments, to reach a lane. */
const reach = (events: ReadonlyArray<Event>, config: Config = t.config) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const rules = rulesOf(config);
    let kept: Kept = yield* store.read(repo, ISSUE, rules);
    for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e, rules);
    return kept;
  });

const lastTag = (config: Config = t.config) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const after = yield* store.read(repo, ISSUE, rulesOf(config));
    return after.events.at(-1)?._tag;
  });

const toBuild: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["the parser keeps every line", "the label follows the step"] },
  { _tag: "Planned", plan: "the plan" },
  { _tag: "PlanApproved" },
];
/** A lane in Review at aaaaaaa whose work has PR #12. */
const reviewWithPr: ReadonlyArray<Event> = [...toBuild, { _tag: "Built", pr: 12 }, { _tag: "ChecksPassed", sha: SHA }];
const examStart: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["it works"] },
  { _tag: "Planned", plan: "the plan", exam: [{ path: "AGENTS.md", change: "add a rule", why: "the owner asked" }] },
  { _tag: "PlanApproved" },
];
/** An exam lane in ExamReview whose rule changes are exam PR #20. */
const examReview: ReadonlyArray<Event> = [...examStart, { _tag: "ExamLanded", pr: 20, sha: SHA, files: ["AGENTS.md"] }];

const findings = ["the parser drops the last line", "the label is never set", "no test covers the empty case"] as const;
const failed: Event = { _tag: "ReviewFailed", sha: SHA, findings: [...findings], advice: ["name the helper better"] };

const on = (posted: ReadonlyArray<Posted>, n: number) => posted.filter((p) => p.n === n);
const flush = Effect.promise(() => new Promise<void>((r) => setImmediate(r)));

describe("review results go on the PR, after the review's findings", () => {
  it("p1: a failed review on PR #12 goes on PR #12 when it leads to TestFindings, Parked or AwaitDecision", async () => {
    const cases: ReadonlyArray<{ readonly name: string; readonly config: Config; readonly event: Event }> = [
      { name: "TestFindings", config: configOf({ testsFirst: true }), event: failed },
      { name: "Parked", config: configOf({ rounds: 0 }), event: failed },
      {
        name: "AwaitDecision",
        config: configOf(),
        event: { ...failed, disputes: ["the owner chose a flag; the review says a setting fits better"] } as Event,
      },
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
      for (const f of findings) expect(onPr[0]!.body, c.name).toContain(f);
      const onIssue = on(posted, ISSUE);
      for (const p of onIssue) for (const f of findings) expect(p.body, c.name).not.toContain(f);
      expect(onIssue.some((p) => p.body.includes(onPr[0]!.url)), c.name).toBe(true);
    }
  });

  it("p2: a passing review carried to bbbbbbb on a lane with PR #12 leaves the full carry notice on the issue only", async () => {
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
    expect(onIssue[0]!.body).toContain("bbbbbbb");
  });

  it("p3: the PR comment shows the criterion grades the review stored, for a failed and a passed review", async () => {
    const graded: ReadonlyArray<Event> = [
      {
        _tag: "ReviewFailed",
        sha: SHA,
        findings: ["the label is never set"],
        rows: [
          { id: "c1", version: 1, grade: "pass" },
          { id: "c2", version: 1, grade: "fail" },
        ],
      } as Event,
      {
        _tag: "ReviewPassed",
        sha: SHA,
        judged: [
          { id: "c1", version: 1 },
          { id: "c2", version: 1 },
        ],
      } as Event,
    ];
    for (const event of graded) {
      const { posted } = await run(
        Effect.gen(function* () {
          const kept = yield* reach(reviewWithPr);
          return yield* move(t, kept, event);
        }),
      );
      const onPr = on(posted, 12);
      expect(onPr, event._tag).toHaveLength(1);
      const body = onPr[0]!.body;
      expect(/\bc1\b/.test(body) || body.includes("the parser keeps every line"), `${event._tag} shows c1`).toBe(true);
      expect(/\bc2\b/.test(body) || body.includes("the label follows the step"), `${event._tag} shows c2`).toBe(true);
    }
  });

  // Owner decision (2026-12-18, review round 2): no comment queue; issue comment order under a concurrent
  // forge gate is best-effort. Both steps must still leave their issue notes once the posts finish.
  it("p4: an approval saved while the exam review's PR post is in flight still leaves both issue notes", async () => {
    let called!: () => void;
    const calledP = new Promise<void>((r) => (called = r));
    let release!: () => void;
    const releaseP = new Promise<void>((r) => (release = r));
    const { value, posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(examReview);
        const review = yield* Effect.forkChild(move(t, kept, { _tag: "ExamReviewed", sha: SHA }));
        yield* Effect.promise(() => calledP);
        const approve = yield* Effect.forkChild(say(t, "approve"));
        for (let i = 0; i < 20; i++) yield* flush;
        release();
        yield* Fiber.join(review);
        return yield* Fiber.join(approve);
      }),
      [],
      { n: 20, called: () => called(), release: releaseP },
    );
    const onPr = on(posted, 20);
    expect(onPr).toHaveLength(1);
    const onIssue = on(posted, ISSUE);
    expect(onIssue.some((p) => p.body.includes(onPr[0]!.url))).toBe(true);
    expect(onIssue.some((p) => p.body === commentOf({ _tag: "ExamApproved" }, value))).toBe(true);
  });

  it("p5: the failed exam review that spends the last redo posts its findings on exam PR #20, with a linked line and no ask on the issue", async () => {
    const examFindings = ["the rule contradicts AGENTS.md line 4", "the new rule has no example"] as const;
    const redo = {
      _tag: "ExamRedo",
      note: `a review of the rule changes found:\n${examFindings.map((f) => `- ${f}`).join("\n")}`,
      findings: examFindings,
    } as unknown as Event;
    const { value, posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach([
          ...examReview,
          { _tag: "ExamRedo", note: "make the rule shorter" },
          { _tag: "ExamLanded", pr: 20, sha: SHA2, files: ["AGENTS.md"] },
          { _tag: "ExamRedo", note: "keep the old rule too" },
          { _tag: "ExamLanded", pr: 20, sha: SHA, files: ["AGENTS.md"] },
        ]);
        return yield* move(t, kept, redo);
      }),
    );
    expect(value.lane._tag).toBe("Parked");
    const onPr = on(posted, 20);
    expect(onPr).toHaveLength(1);
    for (const f of examFindings) expect(onPr[0]!.body).toContain(f);
    const onIssue = on(posted, ISSUE);
    expect(onIssue).toHaveLength(1);
    expect(onIssue[0]!.body).toContain(onPr[0]!.url);
    expect(onIssue[0]!.body).not.toMatch(/resume|needs you/i);
    for (const f of examFindings) expect(onIssue[0]!.body).not.toContain(f);
  });

  it("p6: an owner's changes at AwaitExamOk stay in full on the issue, even when worded like a review", async () => {
    const note = "a review of the rule changes found that the wording is too broad";
    const { posted } = await run(
      Effect.gen(function* () {
        yield* reach([...examReview, { _tag: "ExamReviewed", sha: SHA }]);
        return yield* say(t, { changes: note });
      }),
    );
    expect(on(posted, 20)).toHaveLength(0);
    const onIssue = on(posted, ISSUE);
    expect(onIssue).toHaveLength(1);
    expect(onIssue[0]!.body).toContain(note);
  });

  it("p8: the PR comment numbers the 3 findings 1 to 3 and the 2 advice 4 and 5", async () => {
    const advice = ["name the helper better", "split the long function"];
    const event: Event = { _tag: "ReviewFailed", sha: SHA, findings: [...findings], advice };
    const { posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(reviewWithPr);
        return yield* move(t, kept, event);
      }),
    );
    const onPr = on(posted, 12);
    expect(onPr).toHaveLength(1);
    // Contiguous ordered block: membership alone would accept a reordered list whose markers still match.
    expect(onPr[0]!.body).toContain(
      "1. the parser drops the last line\n2. the label is never set\n3. no test covers the empty case\n\nAdvice, not blocking:\n4. name the helper better\n5. split the long function",
    );
  });

  it("p8b: rating a number shown in the PR comment rates that same finding or advice item", async () => {
    const rules = ["rule-a", "rule-b", "rule-c"];
    const line = (rule: string) => `[${rule}] x.ts:1 — ${rule} broke — shows: x — wants: y`;
    const event: Event = { _tag: "ReviewFailed", sha: SHA, findings: [line("rule-a"), line("rule-b")], advice: [line("rule-c")] };
    const { value, posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(reviewWithPr);
        yield* move(t, kept, event);
        const rated = [];
        // Rate in an order unlike the posted one, so a lookup that matched by position in another list shows.
        for (const n of [3, 1, 2]) rated.push({ n, rule: (yield* rate(t, n, "noise")).rule });
        return rated;
      }),
    );
    const body = on(posted, 12)[0]!.body;
    for (const { n, rule } of value) expect(body).toMatch(new RegExp(`^${n}\\. \\[${rule}\\] `, "m"));
    expect(value.map((r) => r.rule).sort()).toEqual(rules);
  });

  it("p9: the issue line for a failed review gives the real count, 3 findings, and a Markdown link to the PR comment", async () => {
    const { posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(reviewWithPr);
        return yield* move(t, kept, failed);
      }),
    );
    const onPr = on(posted, 12);
    const onIssue = on(posted, ISSUE);
    expect(onPr).toHaveLength(1);
    expect(onIssue).toHaveLength(1);
    const line = onIssue[0]!.body;
    expect(line).toMatch(/\b3 findings\b/);
    expect(line).toMatch(/\[[^\]]+\]\(/);
    expect(line).toContain(`](${onPr[0]!.url})`);
  });

  it("p10: when the PR comment succeeds and the issue line fails, the review is kept and a warning is logged", async () => {
    const { value, posted, logs } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(reviewWithPr);
        yield* move(t, kept, failed);
        return yield* lastTag();
      }),
      [ISSUE],
    );
    expect(on(posted, 12)).toHaveLength(1);
    expect(value).toBe("ReviewFailed");
    expect(logs.some((l) => /warn/i.test(l.level))).toBe(true);
  });
});
