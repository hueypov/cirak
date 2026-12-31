import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EntryId, Ledger } from "@kalfa/ledger";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean, type LeanAsk, LeanError } from "./lean.ts";
import { Store, testLayer } from "./store.ts";
import { cost, next, report, type Target } from "./work.ts";

// What a run that goes on in an earlier session costs. `claude` prints the whole session's total for it. The model runs
// and GitHub are stand-ins, and the ledger is in memory; git, the steps, `cirak status` and the overview are real.

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const FIRST = "claude:first";
const BACKUP = "claude:second";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "resumed-run-price-"));
  vi.stubEnv("CIRAK_HOME", join(dir, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const git = (...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", join(dir, "work"), ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (text: string) => {
  writeFileSync(join(dir, "work", "src", "posts.ts"), text);
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "work");
};

/** A project with one file on main, pushed to its origin. */
const project = () => {
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(dir, "origin.git")]);
  execFileSync("git", ["init", "-q", "-b", "main", join(dir, "work")]);
  mkdirSync(join(dir, "work", "src"));
  commit("export const post = () => 2;\n");
  git("remote", "add", "origin", join(dir, "origin.git"));
  git("push", "-q", "origin", "main");
};

/** Every step runs on one model, so no backup runs unless `backup` names another. */
const configOf = (backup = FIRST): Config => {
  const on = { model: FIRST, backup };
  const agents = {
    ...defaults.agents,
    triage: { ...defaults.agents.triage, ...on },
    plan: { ...defaults.agents.plan, ...on },
    tests: { ...defaults.agents.tests, ...on },
    review: { ...defaults.agents.review, ...on },
  };
  return { ...defaults, agents };
};
const targetOf = (config: Config): Target => ({ repo, issue: ISSUE, root: join(dir, "work"), config });

const forge = Forge.of({
  issue: () => Effect.succeed({ number: ISSUE, title: "Post once", body: "posts once", open: true, labels: [], url: "", comments: [] }),
  issues: () => Effect.succeed([]),
  comment: () => Effect.succeed({ url: "" }),
  setLabel: () => Effect.void,
} as unknown as Forge["Service"]);

/** How one run ends: the price it reports, and its form, or how it fails. */
type Played = { readonly usd: number | null; readonly form?: unknown; readonly fails?: LeanError["kind"] };

/** No step takes this form. */
const REFUSED = {};
/** Triage's question to the owner: a good form, and the lane then waits on a person. */
const ASKED = { answer: "ask", doneWhen: [], rule: null, reason: null, duplicateOf: null, question: "Which one?", options: ["this", "that"] };
const PLANNED = {
  size: { small: false, why: "it needs a test first" },
  plan: "Post once",
  files: [{ path: "src/posts.ts", new: false }],
  covers: [{ criterion: "c1", by: "post in src/posts.ts" }],
  properties: [{ when: "a post is made", result: "it is posted once", why: "else it posts twice", behavior: "new", code: [], tool: "test" }],
  noTestsWhy: null,
  api: null,
  exam: [],
  doneWhen: [{ id: "c1", text: "posts once" }],
  tasks: [{ title: "Post once", criteria: ["c1"], files: ["src/posts.ts"] }],
  questions: [],
  gaps: [],
  pointers: [],
  jobs: [],
};
const REVIEWED = {
  rows: [{ id: "c1", grade: "pass", where: [{ file: "src/posts.ts", first: 1, last: 1 }], says: "it posts once", limit: null }],
  findings: [],
  skipped: [],
  gaps: [],
};

/** Plays the runs in order. A new session gets a name of its own; a resumed one keeps its name. */
const player = (script: ReadonlyArray<Played>) => {
  const asks: Array<LeanAsk> = [];
  const lean = Lean.of({
    run: (ask) => {
      const played = script[asks.length];
      asks.push(ask);
      if (played === undefined) return Effect.die("more runs than this test plays");
      const { usd, form, fails } = played;
      return fails === undefined
        ? Effect.succeed({ session: ask.resume ?? `session-${asks.length}`, form, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd })
        : Effect.fail(new LeanError({ kind: fails, why: `it ended: ${fails}`, usd, usage: null }));
    },
  });
  return { asks, lean };
};

/** Adds events to the lane, as if its steps had left them. */
const add = (t: Target, events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const rules = rulesOf(t.config);
    let kept = yield* store.read(repo, ISSUE, rules);
    for (const event of events) kept = yield* store.append(repo, ISSUE, kept, event, rules);
  });

/** Does `work` on a fresh ledger, then reads what `cirak status` and the overview show. */
const shown = (t: Target, lean: Lean["Service"], work: Effect.Effect<unknown, unknown, Store | Ledger | Forge | Lean>) => {
  const ledger = MemoryLedger.layer();
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* work;
      const status = yield* cost(t);
      const overview = yield* report(t.config);
      return { status, lane: overview.lanes.find((l) => l.lane === `acme/web#${ISSUE}`) };
    }).pipe(
      Effect.provideService(Forge, forge),
      Effect.provideService(Lean, lean),
      Effect.provide(Layer.mergeAll(ledger, testLayer.pipe(Layer.provide(ledger)), Logger.layer([Logger.make(() => {})]))),
    ),
  );
};

/** Plays `script` on the step after `events`. */
const played = async (script: ReadonlyArray<Played>, events: ReadonlyArray<Event> = [], config = configOf()) => {
  project();
  const t = targetOf(config);
  const { asks, lean } = player(script);
  const got = await shown(t, lean, add(t, events).pipe(Effect.andThen(Effect.exit(next(t)))));
  // The stand-in was asked for exactly the runs the test speaks of.
  expect(asks).toHaveLength(script.length);
  return { ...got, asks };
};

type OldRow = { readonly step: string; readonly session: string | null; readonly usd: number | null };

/** Rows as they were kept before this change, put on the ledger itself. */
const old = (rows: ReadonlyArray<OldRow>) => {
  const t = targetOf(configOf());
  const work = Effect.gen(function* () {
    yield* add(t, [{ _tag: "Triaged", doneWhen: ["posts once"] }]);
    const ledger = yield* Ledger;
    for (const [i, row] of rows.entries())
      yield* ledger.append(`cost/acme/web/${ISSUE}`, EntryId.make(`${i + 1}-spend`), {
        type: "Spend",
        body: { step: row.step, model: FIRST, session: row.session, usd: row.usd, input: 0, cacheWrite: 0, cacheRead: 0, output: 0 },
      });
  });
  return shown(t, player([]).lean, work);
};

/** The runs' prices, in order, to a millionth of a dollar. */
const pricesOf = (runs: ReadonlyArray<{ readonly usd: number | null }>) =>
  runs.map(({ usd }) => (usd === null ? null : Math.round(usd * 1_000_000) / 1_000_000));

const toTests: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  {
    _tag: "Planned",
    plan: "Post once",
    properties: [{ id: "p1", when: "a post is made", result: "it is posted once", why: "else it posts twice", behavior: "new", code: [] }],
  },
  { _tag: "PlanApproved" },
];
const testsFirst = (): Config => ({
  ...configOf(),
  tests: { ...defaults.tests, run: ["true"] },
  mutation: { ...defaults.mutation, on: false },
});

describe("the price of a run that goes on in a session", () => {
  it("p1: lists the second run at only what it added", async () => {
    const { status, asks } = await played([
      { usd: 1.277, form: REFUSED },
      { usd: 1.466, form: ASKED },
    ]);
    expect(asks[1]!.resume).toBe("session-1");
    expect(status.runs).toHaveLength(2);
    expect(status.runs[1]!.usd).toBeCloseTo(0.189, 6);
  }, 60_000);

  it("p2: totals the session once, in status and in the overview", async () => {
    const { status, lane } = await played([
      { usd: 1.277, form: REFUSED },
      { usd: 1.466, form: ASKED },
    ]);
    expect(status.usd).toBeCloseTo(1.466, 6);
    expect(lane?.usd).toBeCloseTo(1.47, 6);
  }, 60_000);

  it("p3: lists each of two resumed runs at what it added to the total before it", async () => {
    const { status } = await played(
      [
        { usd: 1, form: REFUSED },
        { usd: 1.2, form: REFUSED },
        { usd: 1.5, form: REFUSED },
      ],
      toTests,
      testsFirst(),
    );
    expect(status.runs.map((run) => run.step)).toEqual(["Tests", "Tests", "Tests"]);
    expect(pricesOf(status.runs)).toEqual([1, 0.2, 0.3]);
  }, 60_000);

  it("p4: lists a second run that cost more than the first at its own price", async () => {
    const { status } = await played([
      { usd: 0.2, form: REFUSED },
      { usd: 0.7, form: ASKED },
    ]);
    expect(status.runs).toHaveLength(2);
    expect(status.runs[1]!.usd).toBeCloseTo(0.5, 6);
  }, 60_000);

  it("p5: lists a resumed run that stopped at its budget at only what it added", async () => {
    const { status } = await played([
      { usd: 0.8, form: REFUSED },
      { usd: 1.02, fails: "budget" },
    ]);
    expect(status.runs).toHaveLength(2);
    expect(status.runs[1]!.usd).toBeCloseTo(0.22, 6);
  }, 60_000);

  it("p6: lists a resumed run with no price when the first run's price is unknown", async () => {
    const { status } = await played([
      { usd: null, form: REFUSED },
      { usd: 0.7, form: ASKED },
    ]);
    expect(status.runs).toHaveLength(2);
    expect(status.runs[1]!.usd).toBeNull();
  }, 60_000);

  it("p7: lists a resumed run that failed at $0 at $0, never below", async () => {
    const { status } = await played([
      { usd: 0.5, form: REFUSED },
      { usd: 0, fails: "failed" },
    ]);
    expect(status.runs).toHaveLength(2);
    expect(status.runs[1]!.usd).toBeCloseTo(0, 6);
  }, 60_000);

  it("p8: keeps the whole price of a backup, which starts a session of its own", async () => {
    const { status, asks } = await played(
      [
        { usd: 0.5, form: REFUSED },
        { usd: 0.6, fails: "failed" },
        { usd: 0.9, form: ASKED },
      ],
      [],
      configOf(BACKUP),
    );
    expect(asks[2]!.resume).toBeNull();
    const backups = status.runs.filter((run) => run.model === BACKUP);
    expect(pricesOf(backups)).toEqual([0.9]);
  }, 60_000);

  it("measures from the highest total the session has reported, so a report of $0 between does not count the first run again", async () => {
    const { status } = await played(
      [
        { usd: 0.5, form: REFUSED },
        { usd: 0, form: REFUSED },
        { usd: 0.7, form: REFUSED },
      ],
      toTests,
      testsFirst(),
    );
    expect(pricesOf(status.runs)).toEqual([0.5, 0, 0.2]);
  }, 60_000);
});

describe("rows from before this change", () => {
  it("p9: totals a session's old rows once, in status and in the overview", async () => {
    const { status, lane } = await old([
      { step: "Tests", session: "s", usd: 1 },
      { step: "Tests", session: "s", usd: 1.2 },
      { step: "Tests", session: "s", usd: 1.5 },
    ]);
    expect(status.usd).toBeCloseTo(1.5, 6);
    expect(lane?.usd).toBeCloseTo(1.5, 6);
  });

  it("p10: keeps the price of old rows with different sessions, or with none", async () => {
    const { status } = await old([
      { step: "Plan", session: "a", usd: 1 },
      { step: "Plan", session: "b", usd: 1.2 },
      { step: "Plan", session: null, usd: 1.3 },
      { step: "Plan", session: null, usd: 1.5 },
    ]);
    expect(pricesOf(status.runs)).toEqual([1, 1.2, 1.3, 1.5]);
  });
});

describe("the job: a lane whose plan and review were each asked again once", () => {
  const expectOnce = ({ status, lane }: Awaited<ReturnType<typeof shown>>) => {
    expect(pricesOf(status.runs)).toEqual([1.277, 0.189, 1.027, 0.104]);
    expect(status.usd).toBeCloseTo(2.597, 6);
    expect(lane?.usd).toBeCloseTo(2.6, 6);
  };

  it("counts each run once when the runs are recorded now", async () => {
    project();
    commit("export const post = () => 1;\n");
    const head = git("rev-parse", "HEAD");
    git("update-ref", `refs/cirak/lane/${ISSUE}`, head);
    git("reset", "-q", "--hard", "HEAD~1");
    const t = targetOf(configOf());
    const { asks, lean } = player([
      { usd: 1.277, form: REFUSED },
      { usd: 1.466, form: PLANNED },
      { usd: 1.027, form: REFUSED },
      { usd: 1.131, form: REVIEWED },
    ]);
    const work = Effect.gen(function* () {
      yield* add(t, [{ _tag: "Triaged", doneWhen: ["posts once"] }]);
      yield* Effect.exit(next(t));
      yield* add(t, [{ _tag: "PlanApproved" }, { _tag: "Built" }, { _tag: "ChecksPassed", sha: head }]);
      // After the passed review the lane goes on to GitHub, which this stand-in does not play.
      yield* Effect.exit(next(t));
    });
    const got = await shown(t, lean, work);
    expect(asks).toHaveLength(4);
    expect(got.status.runs.map((run) => run.step)).toEqual(["Plan", "Plan", "Review", "Review"]);
    expectOnce(got);
  }, 60_000);

  it("counts each run once when the rows were recorded before this change", async () => {
    expectOnce(
      await old([
        { step: "Plan", session: "plan", usd: 1.277 },
        { step: "Plan", session: "plan", usd: 1.466 },
        { step: "Review", session: "review", usd: 1.027 },
        { step: "Review", session: "review", usd: 1.131 },
      ]),
    );
  });
});
