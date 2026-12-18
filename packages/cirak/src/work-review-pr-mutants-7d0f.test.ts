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

type Posted = { readonly n: number; readonly body: string };

// The PR comment succeeds but GitHub hands back `prUrl` as its permalink.
const fakeForge = (posted: Array<Posted>, prUrl: string) => {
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
      posted.push({ n, body });
      return Effect.succeed({ url: n === 12 ? prUrl : `https://github.com/acme/web/issues/${n}#issuecomment-${id}` });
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

const storeLayer = () => testLayer.pipe(Layer.provide(MemoryLedger.layer()));
const quiet = Logger.layer([Logger.make(() => {})]);

const reach = (events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const rules = rulesOf(config);
    let kept: Kept = yield* store.read(repo, ISSUE, rules);
    for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e, rules);
    return kept;
  });

const withPr: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["the parser keeps every line", "the label follows the step"] } as unknown as Event,
  { _tag: "Planned", plan: "the plan" } as unknown as Event,
  { _tag: "PlanApproved" } as unknown as Event,
  { _tag: "Built", pr: 12 } as Event,
  { _tag: "ChecksPassed", sha: SHA } as Event,
];

const findings = ["the parser drops a line", "the label is stale", "the test is flaky"];

const runWith = async (prUrl: string) => {
  const posted: Array<Posted> = [];
  const event = { _tag: "ReviewFailed", sha: SHA, findings } as unknown as Event;
  const program = Effect.gen(function* () {
    const kept = yield* reach(withPr);
    return yield* move(t, kept, event);
  });
  await Effect.runPromise(
    program.pipe(
      Effect.provideService(Forge, fakeForge(posted, prUrl)),
      Effect.provide(Layer.mergeAll(storeLayer(), quiet)),
    ) as Effect.Effect<unknown, unknown, never>,
  );
  return posted;
};

describe("review on the PR: a PR comment with no usable permalink", () => {
  it("an empty permalink from the forge sends the full review to the issue, not a link to nowhere", async () => {
    const posted = await runWith("");
    const onIssue = posted.filter((p) => p.n === ISSUE);
    expect(onIssue).toHaveLength(1);
    for (const f of findings) expect(onIssue[0]!.body).toContain(f);
    expect(onIssue[0]!.body).not.toContain("](");
  });

  it("a whitespace-only permalink from the forge counts as empty and sends the full review to the issue", async () => {
    const posted = await runWith("   \n");
    const onIssue = posted.filter((p) => p.n === ISSUE);
    expect(onIssue).toHaveLength(1);
    for (const f of findings) expect(onIssue[0]!.body).toContain(f);
    expect(onIssue[0]!.body).not.toContain("](");
  });
});
