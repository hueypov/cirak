import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkAt, type CheckResult } from "./check.ts";
import { defaults, rulesOf, type Config } from "./config.ts";
import { Forge } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean } from "./lean.ts";
import { checkHead, type LocalRun } from "./local-checks.ts";
import { Store, testLayer } from "./store.ts";
import * as Work from "./work.ts";

const base = vi.hoisted(() => ({ workflows: true }));

// Main is current, and each test says whether it holds workflows.
vi.mock("./local.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./local.ts")>(),
  fetchBase: () => "b".repeat(40),
  baseTip: () => "b".repeat(40),
  testedOn: () => "b".repeat(40),
  onBase: (_root: string, path: string) => !path.startsWith(".github/workflows") || base.workflows,
  committed: () => null,
  changedFiles: () => ["src/parser.ts"],
  diffOf: () => "",
  sweep: () => 0,
}));
vi.mock("./logs.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./logs.ts")>(),
  childSpends: () => [],
}));
vi.mock("./local-checks.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./local-checks.ts")>(),
  checkHead: vi.fn(),
}));
vi.mock("./check.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./check.ts")>(),
  checkAt: vi.fn(),
}));

const MINUTE = 60_000;
const START = Date.UTC(2026, 0, 5, 9);
const repo = { owner: "acme", name: "parser" };
const issue = 78;
const pr = 7;
const sha = "a".repeat(40);
const merged = "c".repeat(40);
const LOCAL = "local-typecheck";

/** Ship merges the feature PR, ExamMerge the rule changes' PR. */
type Gate = "Ship" | "ExamMerge";
const GATES = ["Ship", "ExamMerge"] as const;

/** One job on GitHub. `from`: milliseconds after the start at which GitHub first lists it. */
type Job = { readonly name: string; readonly required: boolean; readonly state: "green" | "red" | "pending"; readonly from?: number };

type World = {
  readonly gate: Gate;
  readonly github: Config["github"];
  readonly workflows: boolean;
  readonly local: "green" | "red" | "none";
  readonly jobs: ReadonlyArray<Job>;
};

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cirak-default-gate-"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(checkHead).mockReset();
  vi.mocked(checkAt).mockReset();
  base.workflows = true;
  rmSync(root, { recursive: true, force: true });
});

const history = (gate: Gate): ReadonlyArray<Event> => {
  const triage: Event = { _tag: "Triaged", doneWhen: ["Preserve every line"] };
  if (gate === "ExamMerge") return [
    triage,
    { _tag: "Planned", plan: "Update the parser rules", exam: [{ path: "AGENTS.md", change: "Require line preservation", why: "Keep the parser contract" }] },
    { _tag: "PlanApproved" },
    { _tag: "ExamLanded", pr, sha, files: ["AGENTS.md"] },
    { _tag: "ExamReviewed", sha },
    { _tag: "ExamApproved" },
  ];
  return [
    triage,
    { _tag: "Planned", plan: "Preserve lines in the parser" },
    { _tag: "PlanApproved" },
    { _tag: "Built", pr },
    { _tag: "ChecksPassed", sha },
    { _tag: "ReviewPassed", sha, judged: [{ id: "c1", version: 1 }] },
  ];
};

const localRun = (local: World["local"]): LocalRun =>
  local === "none"
    ? { asked: sha, at: null, results: [], why: "Could not create the detached checkout" }
    : { asked: sha, at: sha, results: [{ name: LOCAL, state: local }] };

const localCheck = (local: World["local"]): CheckResult =>
  local === "none"
    ? { _tag: "Broken", why: "Could not create the detached checkout" }
    : local === "red"
      ? { _tag: "Red", name: LOCAL, output: `${LOCAL} failed` }
      : { _tag: "Green", ran: [LOCAL] };

/** Runs `work` on the fake clock: each time it only sleeps, the clock goes to the end of that sleep. */
const onClock = async <A>(work: () => Promise<A>): Promise<A> => {
  let done = false;
  const running = work();
  running.then(() => { done = true; }, () => { done = true; });
  for (let turns = 0; !done; turns++) {
    if (turns > 100_000 || Date.now() - START > 60 * MINUTE) throw new Error("the merge step did not end");
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (!done && vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
  }
  return running;
};

/** One run of the merge step on a reviewed lane, and what it left. */
const mergeStep = async (world: World) => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: START });
  base.workflows = world.workflows;
  vi.mocked(checkHead).mockReset().mockReturnValue(Effect.succeed(localRun(world.local)));
  vi.mocked(checkAt).mockReset().mockResolvedValue(localCheck(world.local));
  const config: Config = { ...defaults, github: world.github, checks: [{ name: LOCAL, run: ["node", "test.js"] }] };
  const target: Work.Target = { root, repo, issue, config };
  const listed = () => world.jobs.filter((job) => Date.now() - START >= (job.from ?? 0));
  const merges: Array<{ pr: number; sha: string }> = [];
  const unused = () => Effect.die("Unexpected forge operation");
  const forge = Forge.of({
    canonical: unused, defaultBranch: unused, openPr: unused, prFor: unused,
    issues: unused, login: unused, reviews: unused,
    issue: () => Effect.succeed({ title: "Parser", body: "Preserve every line", url: "https://github.com/acme/parser/issues/78", open: true }),
    pr: () => Effect.succeed({ head: sha, branch: "parser", state: "open" as const, merged: null, url: "https://github.com/acme/parser/pull/7" }),
    comment: () => Effect.succeed({ url: "https://github.com/acme/parser/issues/78#issuecomment-1" }),
    setLabel: () => Effect.void,
    closeIssue: () => Effect.void,
    // Both reads show the same jobs. No app is named, so no log is fetched with `gh`.
    checkRuns: () => Effect.sync(() => listed().map((job, i) => ({
      id: i + 1,
      name: job.name,
      status: job.state === "pending" ? "in_progress" : "completed",
      conclusion: job.state === "pending" ? null : job.state === "green" ? "success" : "failure",
      app: null,
    }))),
    githubChecks: () => Effect.sync(() => ({
      complete: true,
      contexts: listed().map((job) => ({ kind: "check" as const, name: job.name, required: job.required, state: job.state })),
    })),
    merge: (_repo, ready) => Effect.sync(() => {
      merges.push({ pr: ready.pr, sha: ready.sha });
      return merged;
    }),
  });
  const layer = testLayer.pipe(Layer.provide(MemoryLedger.layer()));
  const ended = await onClock(() => Effect.runPromise(Effect.gen(function* () {
    const store = yield* Store;
    const rules = rulesOf(config);
    let kept = yield* store.read(repo, issue, rules);
    for (const event of history(world.gate)) kept = yield* store.append(repo, issue, kept, event, rules);
    expect(kept.lane._tag).toBe(world.gate);
    const answer = yield* Work.next(target);
    const after = yield* store.read(repo, issue, rules);
    return { answer, lane: after.lane, events: after.events.slice(kept.events.length) };
  }).pipe(
    Effect.provideService(Forge, forge),
    Effect.provideService(Lean, { run: () => Effect.die("Unexpected agent run") }),
    Effect.provide(layer),
  )));
  const took = Date.now() - START;
  vi.useRealTimers();
  return { ...ended, merges, took };
};

type Ended = Awaited<ReturnType<typeof mergeStep>>;

const expectMerged = (ended: Ended, label: string) => {
  expect(ended.merges, label).toEqual([{ pr, sha }]);
};

/** Not merged, and back for a fix; `named` is in the problem the fixer is given. */
const expectFix = (ended: Ended, named: string | null, label: string) => {
  expect(ended.merges, label).toEqual([]);
  expect(ended.lane._tag, label).toBe("Fix");
  if (named !== null) expect(JSON.stringify(ended.lane._tag === "Fix" ? ended.lane.problem : null), label).toContain(named);
};

/** Not merged, and stopped for the owner with what they can change. */
const expectOwnerStop = (ended: Ended, label: string) => {
  expect(ended.merges, label).toEqual([]);
  expect(ended.lane._tag, label).toBe("Parked");
  const said = ended.answer.mover === "person" ? ended.answer.ask : "";
  expect(said, label).toMatch(/\brequire\b/i);
  expect(said, label).toContain("[checks] github");
  expect(said, label).toMatch(/\bevery\b/);
  expect(said, label).toMatch(/\bnone\b/);
};

const green: Job = { name: "required-suite", required: true, state: "green" };
const optional = (state: Job["state"]): Job => ({ name: "optional-mutation", required: false, state });
const unset = { github: null, workflows: true, local: "green" } as const;

/** GitHub with no required check and nothing running. */
const NOTHING_REQUIRED = [
  { what: "no check at all", jobs: [] },
  { what: "only a green optional check", jobs: [optional("green")] },
] as const;

it("p1: with no setting and no workflows, green local checks merge the feature PR and the rule-changes PR", async () => {
  for (const gate of GATES) {
    expectMerged(await mergeStep({ gate, github: null, workflows: false, local: "green", jobs: [] }), gate);
  }
}, 20_000);

it("p2: with no setting and no workflows, a red local check sends the feature PR back for a fix that names it", async () => {
  expectFix(await mergeStep({ gate: "Ship", github: null, workflows: false, local: "red", jobs: [] }), LOCAL, "Ship");
}, 20_000);

it("p3: with no setting and no workflows, a head with no local result merges neither PR", async () => {
  for (const gate of GATES) {
    const ended = await mergeStep({ gate, github: null, workflows: false, local: "none", jobs: [] });
    expect(ended.merges, gate).toEqual([]);
    expect(ended.events.map((event) => event._tag), gate).not.toContain(gate === "Ship" ? "Merged" : "ExamMerged");
  }
}, 20_000);

it("p4: with no setting and workflows, a green required check merges both PRs past a running or red optional check", async () => {
  for (const gate of GATES) {
    for (const state of ["pending", "red"] as const) {
      expectMerged(await mergeStep({ ...unset, gate, jobs: [green, optional(state)] }), `${gate} / optional ${state}`);
    }
  }
}, 20_000);

it("p5: with no setting and workflows, a red required check blocks the merge and is named for the fixer", async () => {
  const red: Job = { name: "contract-suite", required: true, state: "red" };
  expectFix(await mergeStep({ ...unset, gate: "Ship", jobs: [red, optional("green")] }), red.name, "Ship");
}, 20_000);

it("p6: with no setting and workflows, no required check and nothing running stops both PRs for the owner after 2 minutes", async () => {
  for (const gate of GATES) {
    for (const { what, jobs } of NOTHING_REQUIRED) {
      const label = `${gate} / ${what}`;
      const ended = await mergeStep({ ...unset, gate, jobs });
      expectOwnerStop(ended, label);
      expect(ended.took, label).toBeGreaterThanOrEqual(2 * MINUTE);
      expect(ended.took, label).toBeLessThanOrEqual(3 * MINUTE);
    }
  }
}, 20_000);

it("p7: with no setting and workflows, an optional check that never ends stops the lane for the owner within one watch", async () => {
  for (const gate of GATES) {
    const ended = await mergeStep({ ...unset, gate, jobs: [optional("pending")] });
    expectOwnerStop(ended, gate);
    // Half a minute over allows for the last poll.
    expect(ended.took, gate).toBeLessThanOrEqual(8.5 * MINUTE);
  }
}, 20_000);

it("p8: with no setting and workflows, a red required check that shows a minute late still sends the PR back for a fix", async () => {
  const late: Job = { name: "contract-suite", required: true, state: "red", from: MINUTE };
  expectFix(await mergeStep({ ...unset, gate: "Ship", jobs: [optional("green"), late] }), null, "Ship");
}, 20_000);

it("p9: with `required` set by hand, no required check and nothing running stops the lane for the owner after 2 minutes", async () => {
  for (const gate of GATES) {
    for (const { what, jobs } of NOTHING_REQUIRED) {
      const label = `${gate} / ${what}`;
      const ended = await mergeStep({ gate, github: "required", workflows: true, local: "green", jobs });
      expectOwnerStop(ended, label);
      expect(ended.took, label).toBeGreaterThanOrEqual(2 * MINUTE);
      expect(ended.took, label).toBeLessThanOrEqual(3 * MINUTE);
    }
  }
}, 20_000);

it("p11: with `every` set, an optional check still running through the watch keeps the lane waiting and unmerged", async () => {
  for (const gate of GATES) {
    const ended = await mergeStep({ gate, github: "every", workflows: true, local: "green", jobs: [green, optional("pending")] });
    expect(ended.answer.mover, gate).toBe("wait");
    expect(ended.lane._tag, gate).toBe(gate);
    expect(ended.merges, gate).toEqual([]);
  }
}, 20_000);
