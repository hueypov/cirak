import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { rulesOf } from "./config.ts";
import { Forge, ForgeError, type Repo } from "./forge.ts";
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
    effect.pipe(Effect.provideService(Forge, fakeForge(posted, [])), Effect.provide(layer)) as Effect.Effect<A, unknown, never>,
  ).then((value) => ({ value, posted }));
};

const reach = (events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    let kept: Kept = yield* store.read(repo, ISSUE, rules);
    for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e, rules);
    return kept;
  });

const moveAfter = (lane: ReadonlyArray<Event>, event: Event) =>
  Effect.gen(function* () {
    const kept = yield* reach(lane);
    return yield* move(t, kept, event);
  });

const toBuild: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["it works"] },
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

describe("the short review line on the issue", () => {
  it("a first-round passed review with no advice leaves exactly the short passed line, with no fix round and no resume ask", async () => {
    const { posted } = await run(moveAfter(reviewWithPr, { _tag: "ReviewPassed", sha: SHA }));
    const onPr = posted.filter((p) => p.n === 12);
    const onIssue = posted.filter((p) => p.n === ISSUE);
    expect(onPr).toHaveLength(1);
    expect(onIssue).toHaveLength(1);
    const line = onIssue[0]!.body;
    expect(line).not.toContain("fix round");
    expect(line).not.toMatch(/resume/i);
    expect(line).toBe(`**çırak** · Review passed at aaaaaaa, on [#12](${onPr[0]!.url}).`);
  });

  it("a failed review that starts fix round 1 says so on the issue line, as the lane's other comments do", async () => {
    const failed: Event = { _tag: "ReviewFailed", sha: SHA, findings: ["a", "b", "c"], advice: ["d"] };
    const { posted } = await run(moveAfter(reviewWithPr, failed));
    const onPr = posted.filter((p) => p.n === 12);
    const onIssue = posted.filter((p) => p.n === ISSUE);
    expect(onPr).toHaveLength(1);
    expect(onIssue).toHaveLength(1);
    expect(onPr[0]!.body.endsWith(" (fix round 1)")).toBe(true);
    expect(onIssue[0]!.body.endsWith(" (fix round 1)")).toBe(true);
    expect(onIssue[0]!.body).not.toMatch(/resume/i);
  });

  it("rule changes sent back with 2 findings say 2 findings on the issue line", async () => {
    const findings = ["the rule contradicts line 4", "the new rule has no example"] as const;
    const redo = {
      _tag: "ExamRedo",
      note: `a review of the rule changes found:\n${findings.map((f) => `- ${f}`).join("\n")}`,
      findings,
    } as unknown as Event;
    const { posted } = await run(moveAfter(examReview, redo));
    const onIssue = posted.filter((p) => p.n === ISSUE);
    expect(onIssue).toHaveLength(1);
    expect(onIssue[0]!.body).toContain("2 findings");
  });

  it("the owner asking for changes to the rule changes is not a review, so it stays on the issue only", async () => {
    const { posted } = await run(
      moveAfter([...examReview, { _tag: "ExamReviewed", sha: SHA }], { _tag: "ExamRedo", note: "make the rule shorter" }),
    );
    expect(posted.map((p) => p.n)).toEqual([ISSUE]);
    expect(posted[0]!.body).toContain("make the rule shorter");
  });
});
