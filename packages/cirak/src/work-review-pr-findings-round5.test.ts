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

const C1 = "the parser keeps every line";
const C2 = "the label follows the step";
const toBuild: ReadonlyArray<Event> = [{ _tag: "Triaged", doneWhen: [C1, C2] }, { _tag: "Planned", plan: "the plan" }, { _tag: "PlanApproved" }];
const reviewWithPr: ReadonlyArray<Event> = [...toBuild, { _tag: "Built", pr: 12 }, { _tag: "ChecksPassed", sha: SHA }];
/** An exam lane in ExamReview whose rule changes are exam PR #20. */
const examReview: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["it works"] },
  { _tag: "Planned", plan: "the plan", exam: [{ path: "AGENTS.md", change: "add a rule", why: "the owner asked" }] },
  { _tag: "PlanApproved" },
  { _tag: "ExamLanded", pr: 20, sha: SHA, files: ["AGENTS.md"] },
];

const on = (posted: ReadonlyArray<Posted>, n: number) => posted.filter((p) => p.n === n);

const redoAtExamReview = (note: string) =>
  run(
    Effect.gen(function* () {
      const kept = yield* reach(examReview);
      return yield* move(t, kept, { _tag: "ExamRedo", note } as Event);
    }),
  );

describe("review results on the PR: the review's fifth findings", () => {
  it("p1: a note-only ExamRedo at ExamReview stays in full on the issue, whatever its note's opening words", async () => {
    for (const note of ["the wording is too broad", "a review of the rule changes found:\n- the wording is too broad"]) {
      const { posted } = await redoAtExamReview(note);
      expect(on(posted, 20)).toHaveLength(0);
      const onIssue = on(posted, ISSUE);
      expect(onIssue).toHaveLength(1);
      expect(onIssue[0]!.body).toContain("the wording is too broad");
    }
  });

  it("p2: a note-only exam redo whose first finding ends with a colon never gets a finding count on the issue", async () => {
    const note = "a review of the rule changes found:\n- The rule omits this case:\n- The fallback loses the state";
    const { posted } = await redoAtExamReview(note);
    const onIssue = on(posted, ISSUE);
    expect(onIssue.length).toBeGreaterThan(0);
    for (const p of onIssue) expect(p.body).not.toMatch(/\b\d+ findings?\b/);
    const issueText = onIssue.map((p) => p.body).join("\n");
    expect(issueText).toContain("The rule omits this case:");
    expect(issueText).toContain("The fallback loses the state");
  });

  it("p3: the PR comment shows each grade at its stored version, v2 included, and every new done-when line", async () => {
    const found = ["the PR comment keeps every grade it was given", "the issue line links to the PR comment"];
    const event = {
      _tag: "ReviewFailed",
      sha: SHA,
      findings: ["the label is never set"],
      rows: [
        { id: "c1", version: 2, grade: "pass" },
        { id: "c2", version: 1, grade: "fail" },
      ],
      found,
    } as unknown as Event;
    const { posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(reviewWithPr);
        return yield* move(t, kept, event);
      }),
    );
    const onPr = on(posted, 12);
    expect(onPr).toHaveLength(1);
    const lines = onPr[0]!.body.split("\n");
    const c1 = lines.filter((l) => /\bc1\b/.test(l));
    const c2 = lines.filter((l) => /\bc2\b/.test(l));
    expect(c1.some((l) => /\bv2\b/.test(l) && /\bpass\b/.test(l))).toBe(true);
    expect(c1.some((l) => /\bv1\b/.test(l))).toBe(false);
    expect(c2.some((l) => /\bv1\b/.test(l) && /\bfail\b/.test(l))).toBe(true);
    expect(c2.some((l) => /\bv2\b/.test(l))).toBe(false);
    for (const f of found) expect(onPr[0]!.body).toContain(f);
  });

  it("p5: a carried review's issue comment names both heads and says why it could be carried", async () => {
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
    expect(body).toContain("Review carried from aaaaaaa to bbbbbbb");
    // Full reason: not a shortened "(main diff)" stand-in that still matches loose keyword checks.
    expect(body).toContain("only main moved under it");
    expect(body).toContain("the reviewed diff replays to exactly this head");
  });
});
