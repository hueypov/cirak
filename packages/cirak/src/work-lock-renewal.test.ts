import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Cause, Effect, Exit, Fiber, Layer, Logger } from "effect";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import { templateOf } from "./git-template.ts";
import type { Event } from "./lane.ts";
import { Lean, LeanError } from "./lean.ts";
import { saveLane, workspace } from "./local.ts";
import { Store, StoreError, testLayer } from "./store.ts";
import { claim, next, type Target } from "./work.ts";

// An operator keeps its lane's lock for as long as `next` works, and writes nothing once another took the lane
// (issue #126). Real git projects and real commands; GitHub and the model are stand-ins, and the ledger is in memory.
// The project is built once and copied for each test.
//
// A long command here is a real process that waits on a socket until the test lets it end, so no test guesses how long
// to wait. If nobody lets it end, it ends by itself after CAP. Where a test needs lock lives to pass, it moves a fake
// clock while the command waits.

// No test reads this machine's own Claude logs.
vi.mock("./logs.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./logs.ts")>()),
  childSpends: () => [],
}));

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 8;
const PR = 7;
const FIRST = "first";
const SECOND = "second";
/** The lock's life in these tests, in milliseconds. */
const TTL = 1500;
/** When a command nobody lets end stops waiting, in milliseconds. */
const CAP = 10_000;

const made: Array<string> = [];
const servers: Array<Server> = [];
const sockets: Array<Socket> = [];
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.CIRAK_HOME;
});
afterEach(() => {
  vi.useRealTimers();
  if (saved === undefined) delete process.env.CIRAK_HOME;
  else process.env.CIRAK_HOME = saved;
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) server.close();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The one test the stand-in writer hands back, and what the test run says of it: it fails, as a new one must. */
const TEST_FILE = "src/posts.test.ts";
const REPORT = {
  testResults: [{ name: TEST_FILE, status: "failed", assertionResults: [{ title: "p1 posts once", status: "failed", failureMessages: ["not built"] }] }],
};

/** The long command: says it runs, waits to be let go, then marks that it ran to its end. */
const SCRIPT = `
const { writeFileSync } = require("node:fs");
const [, path, finished, out] = process.argv;
const end = () => {
  if (out) writeFileSync(out, ${JSON.stringify(JSON.stringify(REPORT))});
  writeFileSync(finished, "");
  process.exit(0);
};
const socket = require("node:net").connect(path);
socket.on("data", end);
socket.on("error", () => process.exit(3));
setTimeout(end, ${CAP});
`;

type Gate = {
  readonly command: readonly [string, ...Array<string>];
  /** Resolves once the command runs. */
  readonly started: Promise<void>;
  /** Resolves once the command's process is gone. */
  readonly gone: Promise<void>;
  /** Whether the command runs now and was not let go yet. */
  readonly running: () => boolean;
  /** Lets the command end. */
  readonly release: () => void;
  /** Whether the command ran to its own end. */
  readonly finished: () => boolean;
};

const gateIn = async (dir: string): Promise<Gate> => {
  const path = join(dir, "s");
  const finished = join(dir, "finished");
  let peer: Socket | null = null;
  let released = false;
  let over = false;
  let onStart = () => {};
  let onGone = () => {};
  const started = new Promise<void>((resolve) => {
    onStart = resolve;
  });
  const gone = new Promise<void>((resolve) => {
    onGone = resolve;
  });
  const server = createServer((socket) => {
    sockets.push(socket);
    peer = socket;
    socket.on("error", () => {});
    socket.on("close", () => {
      over = true;
      onGone();
    });
    socket.resume();
    if (released) socket.write("go");
    onStart();
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(path, () => resolve());
  });
  return {
    command: [process.execPath, "-e", SCRIPT, path, finished],
    started,
    gone,
    running: () => peer !== null && !released && !over,
    release: () => {
      released = true;
      peer?.write("go");
    },
    finished: () => existsSync(finished),
  };
};

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const commit = (at: string, text: string): string => {
  mkdirSync(join(at, "src"), { recursive: true });
  writeFileSync(join(at, "src", "posts.ts"), text);
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", "posts");
  return sh(at, "rev-parse", "HEAD");
};

type World = { readonly root: string; readonly target: Target; readonly sha: string; readonly gate: Gate };

/** The file in each copy of the project that holds the lane's commit. */
const LANE_COMMIT = "lane-commit";

/** A project with an origin, and one commit saved on the issue's lane. */
const project = templateOf((dir) => {
  process.env.CIRAK_HOME = join(dir, "home");
  const origin = join(dir, "r.git");
  const root = join(dir, "r");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  sh(root, "config", "user.email", "t@t");
  sh(root, "config", "user.name", "t");
  sh(root, "config", "commit.gpgsign", "false");
  commit(root, "export const post = () => 0;\n");
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  const sha = commit(workspace(root, repo, ISSUE, "Build", { _tag: "Default" }), "export const post = () => 1;\n");
  saveLane(root, { issue: ISSUE, branch: `cirak-${ISSUE}`, published: false }, sha);
  writeFileSync(join(dir, LANE_COMMIT), sha);
});
afterAll(() => project.drop());

/** The test's own copy of the project, and one long command: its check, or its test run. */
const world = async (long: "check" | "tests"): Promise<World> => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-lock-"));
  made.push(dir);
  project.copyTo(dir);
  process.env.CIRAK_HOME = join(dir, "home");
  const root = join(dir, "r");
  const sha = readFileSync(join(dir, LANE_COMMIT), "utf8");
  const gate = await gateIn(dir);
  const config: Config =
    long === "check"
      ? { ...defaults, github: "none", checks: [{ name: "long", run: gate.command }] }
      : { ...defaults, github: "none", checks: [{ name: "ok", run: ["true"] }], tests: { ...defaults.tests, run: [...gate.command, "{out}"] } };
  return { root, target: { repo, issue: ISSUE, root, config }, sha, gate };
};

const toBuild: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once" },
  { _tag: "PlanApproved" },
];
const toCheck: ReadonlyArray<Event> = [...toBuild, { _tag: "Built" } as Event];
const toReview = (sha: string): ReadonlyArray<Event> => [...toCheck, { _tag: "ChecksPassed", sha }];
const toShip = (sha: string): ReadonlyArray<Event> => [
  ...toBuild,
  { _tag: "Built", pr: PR },
  { _tag: "ChecksPassed", sha },
  { _tag: "ReviewPassed", sha, judged: [{ id: "c1", version: 1 }] },
];
const toTests: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  {
    _tag: "Planned",
    plan: "Post once",
    properties: [{ id: "p1", when: "a post is made", result: "it is posted", why: "else nothing posts", behavior: "new", code: [] }],
  },
  { _tag: "PlanApproved" },
];

/** The test writer's answer: one new test. */
const WRITTEN = {
  files: [{ path: TEST_FILE, text: "// stands in for a test\n" }],
  answers: [{ property: "p1", kind: "test", file: TEST_FILE, name: "p1 posts once", why: null }],
  plants: [],
  gaps: [],
};

/** The reviewer's answer: the one line is met. */
const PASSING = {
  rows: [{ id: "c1", grade: "pass", where: [{ file: "src/posts.ts", first: 1, last: 1 }], says: "read the changed line", limit: null }],
  findings: [],
  skipped: [],
  gaps: [],
};

const noModel = new LeanError({ kind: "failed", why: "no model in this test", usd: null, usage: null });

/** What a run left, for the test to judge. */
type Seen = {
  /** Each renewal kept while the long command ran. `alive`: the lock had not run out just before it. */
  readonly renewals: Array<{ readonly at: number; readonly alive: boolean }>;
  /** How many renewals had been kept when one was made to fail; null when none was. */
  failedAfter: number | null;
  /** Each event `next` kept, and whether the first operator held the lane then. */
  readonly kept: Array<{ readonly tag: string; readonly held: boolean }>;
  readonly comments: Array<string>;
  readonly labels: Array<string>;
  readonly warnings: Array<string>;
  opened: number;
  merged: number;
  /** How much was on GitHub when the second operator took the lane. */
  taken: { readonly comments: number; readonly labels: number } | null;
};

type Ctx = {
  readonly store: Store["Service"];
  readonly seen: Seen;
  /** The second operator takes the lane over. */
  readonly takeOver: Effect.Effect<void>;
};

type Hooks = {
  /** Runs before the ledger takes the `n`th lock write tried while the long command runs; failing it fails the write. */
  readonly onTry?: (n: number) => Effect.Effect<void, StoreError>;
  readonly onComment?: (ctx: Ctx) => Effect.Effect<void>;
  /** The model's form. */
  readonly model?: (ctx: Ctx) => Effect.Effect<unknown, LeanError>;
};

type Needs = Store | Forge | Lean;

/** Runs `use` on a store that holds `events`, and answers what it left. */
const run = <A>(w: World, events: ReadonlyArray<Event>, hooks: Hooks, use: (ctx: Ctx) => Effect.Effect<A, unknown, Needs>) => {
  const seen: Seen = { renewals: [], failedAfter: null, kept: [], comments: [], labels: [], warnings: [], opened: 0, merged: 0, taken: null };
  const logger = Logger.make((said) => {
    if (String(said.logLevel).startsWith("Warn")) seen.warnings.push(`${JSON.stringify(said.message)} ${Cause.pretty(said.cause)}`);
  });
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([logger]));
  const rules = rulesOf(w.target.config);
  const work = Effect.gen(function* () {
    const raw = yield* Store;
    let tries = 0;
    const store = Store.of({
      ...raw,
      hold: (r, issue, lease, rev) =>
        Effect.gen(function* () {
          const before = (yield* raw.lease(r, issue)).lease;
          const at = Date.now();
          const during = w.gate.running();
          if (during && hooks.onTry) yield* hooks.onTry(++tries);
          yield* raw.hold(r, issue, lease, rev);
          if (!during) return;
          seen.renewals.push({ at, alive: before !== null && before.holder === FIRST && before.until > at });
        }),
      append: (r, issue, kept, event, given) =>
        Effect.gen(function* () {
          const lease = (yield* raw.lease(r, issue)).lease;
          const held = lease !== null && lease.holder === FIRST && lease.until > Date.now();
          const after = yield* raw.append(r, issue, kept, event, given);
          seen.kept.push({ tag: event._tag, held });
          return after;
        }),
    });
    const takeOver = claim(w.target, SECOND, true).pipe(
      Effect.provideService(Store, raw),
      Effect.orDie,
      Effect.andThen(
        Effect.sync(() => {
          seen.taken = { comments: seen.comments.length, labels: seen.labels.length };
        }),
      ),
    );
    const ctx: Ctx = { store: raw, seen, takeOver };
    const no = () => Effect.die("not used in this test");
    const forge = Forge.of({
      canonical: no,
      login: no,
      reviews: no,
      checkRuns: no,
      defaultBranch: () => Effect.succeed("main"),
      prFor: () => Effect.succeed(null),
      openPr: () =>
        Effect.sync(() => {
          seen.opened++;
          return PR;
        }),
      issue: () => Effect.succeed({ number: ISSUE, title: "Post once", body: "posts once", open: true, labels: [], url: `https://github.com/o/r/issues/${ISSUE}` }),
      issues: () => Effect.succeed([]),
      comment: (_repo: Repo, _on: number, body: string) =>
        Effect.gen(function* () {
          seen.comments.push(body);
          if (hooks.onComment) yield* hooks.onComment(ctx);
          return { url: `https://github.com/o/r/issues/${ISSUE}#issuecomment-1` };
        }),
      setLabel: (_repo: Repo, _on: number, label: string) =>
        Effect.sync(() => {
          seen.labels.push(label);
        }),
      closeIssue: () => Effect.void,
      pr: () => Effect.succeed({ head: w.sha, branch: `cirak-${ISSUE}`, state: "open", merged: null, url: `https://github.com/o/r/pull/${PR}` }),
      merge: () =>
        Effect.sync(() => {
          seen.merged++;
          return "c".repeat(40);
        }),
    } as unknown as Forge["Service"]);
    const lean = Lean.of({
      run: () =>
        (hooks.model ? hooks.model(ctx) : Effect.fail(noModel)).pipe(
          Effect.map((form) => ({ session: "s", form, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 })),
        ),
    } as unknown as Lean["Service"]);

    let kept = yield* raw.read(repo, ISSUE, rules);
    for (const event of events) kept = yield* raw.append(repo, ISSUE, kept, event, rules);
    const answer = yield* use(ctx).pipe(Effect.provideService(Store, store), Effect.provideService(Forge, forge), Effect.provideService(Lean, lean));
    const after = yield* raw.read(repo, ISSUE, rules);
    return { answer, seen, lane: after.lane._tag as string, events: after.events.map((e) => e._tag as string) };
  }).pipe(Effect.provide(layer));
  return Effect.runPromise(
    work as Effect.Effect<{ readonly answer: A; readonly seen: Seen; readonly lane: string; readonly events: ReadonlyArray<string> }, unknown>,
  );
};

/** The first operator's `next`, with a short lock, and how it ended. */
const firstNext = (w: World) => Effect.exit(next(w.target, FIRST, TTL));

/** The lock was renewed again and again over several lock lives, and had never run out. */
const expectHeld = (seen: Seen) => {
  expect(seen.renewals.length).toBeGreaterThanOrEqual(6);
  expect(seen.renewals.at(-1)!.at - seen.renewals[0]!.at).toBeGreaterThan(2 * TTL);
  expect(seen.renewals.filter((r) => !r.alive)).toEqual([]);
};

/** Moves the fake clock by `ms`, a sixth of a lock life at a time, so everything due on the way runs. */
const pass = (ms: number) =>
  Effect.promise(async () => {
    for (let gone = 0; gone < ms; gone += TTL / 6) await vi.advanceTimersByTimeAsync(TTL / 6);
  });

const fakeClock = () => vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.UTC(2026, 0, 5, 9) });

/** The first operator's `next`, whose long command runs for three lock lives of a fake clock, and how it ended. */
const longNext = (w: World) =>
  Effect.gen(function* () {
    fakeClock();
    const running = yield* Effect.forkChild(firstNext(w));
    yield* Effect.promise(() => w.gate.started);
    yield* pass(3 * TTL);
    w.gate.release();
    return yield* Fiber.join(running);
  });

describe("the lane's lock while next works", { timeout: 60_000 }, () => {
  it("p1: the lock is renewed all through a check that runs for several lock lives", async () => {
    const w = await world("check");
    const { answer, seen } = await run(w, toCheck, {}, () => longNext(w));
    expectHeld(seen);
    expect(seen.kept[0]).toEqual({ tag: "ChecksPassed", held: true });
    expect(answer._tag).toBe("Success");
  });

  it("p2: the lock is renewed all through a run of the tests written first that takes several lock lives", async () => {
    const w = await world("tests");
    const { answer, seen } = await run(w, toTests, { model: () => Effect.succeed(WRITTEN) }, () => longNext(w));
    expectHeld(seen);
    expect(seen.kept[0]).toEqual({ tag: "TestsWritten", held: true });
    expect(answer._tag).toBe("Success");
  });

  it("p3: the lock is renewed all through the local checks before a merge, and the PR is merged", async () => {
    const w = await world("check");
    sh(w.root, "push", "-q", "origin", `${w.sha}:refs/pull/${PR}/head`, `${w.sha}:refs/heads/cirak-${ISSUE}`);
    const { answer, seen, lane } = await run(w, toShip(w.sha), {}, () => longNext(w));
    expectHeld(seen);
    expect(seen.merged).toBe(1);
    expect(lane).toBe("Done");
    expect(answer._tag).toBe("Success");
  });

  it("p4: after one renewal fails, a later one is kept in time and the operator still holds the lane when the step ends", async () => {
    const faults: ReadonlyArray<readonly [string, Effect.Effect<never, StoreError>]> = [
      ["a failure", Effect.fail(new StoreError({ why: "the ledger is busy" }))],
      ["a defect", Effect.die(new Error("the ledger broke"))],
    ];
    for (const [name, fault] of faults) {
      const w = await world("check");
      const { answer, seen } = await run(
        w,
        toCheck,
        {
          onTry: (n) =>
            n === 2
              ? Effect.sync(() => {
                  seenNow.failedAfter = seenNow.renewals.length;
                }).pipe(Effect.andThen(fault))
              : Effect.void,
        },
        (ctx) => {
          seenNow = ctx.seen;
          return longNext(w);
        },
      );
      expect(seen.failedAfter, name).toBe(1);
      expect(seen.renewals.length, name).toBeGreaterThan(1);
      expect(seen.renewals.filter((r) => !r.alive), name).toEqual([]);
      expect(seen.kept[0], name).toEqual({ tag: "ChecksPassed", held: true });
      expect(answer._tag, name).toBe("Success");
    }
  });

  it("p5: a renewal that fails logs a warning with the reason", async () => {
    const reason = "ledger file busy, code 4711";
    const w = await world("check");
    const { seen } = await run(
      w,
      toCheck,
      {
        onTry: (n) => (n === 1 ? Effect.fail(new StoreError({ why: reason })) : Effect.void),
      },
      () => longNext(w),
    );
    expect(seen.warnings.filter((line) => line.includes(reason))).not.toEqual([]);
  });

  it("p6: an operator whose lane is taken over during its check stops with an error and adds no event, comment or label", async () => {
    const w = await world("check");
    const { answer, seen, events } = await run(w, toCheck, {}, (ctx) =>
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(firstNext(w));
        yield* Effect.promise(() => w.gate.started);
        yield* ctx.takeOver;
        w.gate.release();
        return yield* Fiber.join(running);
      }),
    );
    expect(events).toEqual(toCheck.map((e) => e._tag));
    expect(seen.taken).not.toBeNull();
    expect(seen.comments.slice(seen.taken!.comments)).toEqual([]);
    expect(seen.labels.slice(seen.taken!.labels)).toEqual([]);
    expect(answer._tag).toBe("Failure");
  });

  it("p7: an operator whose lane is taken over as it posts its passed review opens no PR and names the new operator", async () => {
    const w = await world("check");
    const { answer, seen, events } = await run(
      w,
      toReview(w.sha),
      {
        model: () => Effect.succeed(PASSING),
        onComment: (ctx) => (ctx.seen.taken === null && ctx.seen.kept.at(-1)?.tag === "ReviewPassed" ? ctx.takeOver : Effect.void),
      },
      // The lock's usual life: this holds with any.
      () => Effect.exit(next(w.target, FIRST)),
    );
    // The fixture holds: the review passed, and the lane was taken then.
    expect(events.at(-1)).toBe("ReviewPassed");
    expect(seen.taken).not.toBeNull();
    expect(seen.opened).toBe(0);
    expect(answer._tag).toBe("Failure");
    const why = Exit.isFailure(answer) ? Cause.squash(answer.cause) : null;
    expect(why instanceof Error ? why.message : String(why)).toContain(SECOND);
  });

  it("p8: an operator does not take the lane back after another took it over and let it go during its step", async () => {
    const w = await world("check");
    fakeClock();
    let letGo = false;
    const { answer } = await run(
      w,
      toReview(w.sha),
      {
        model: (ctx) =>
          Effect.gen(function* () {
            if (!letGo) {
              yield* ctx.takeOver;
              const { lease, rev } = yield* ctx.store.lease(repo, ISSUE).pipe(Effect.orDie);
              yield* ctx.store.hold(repo, ISSUE, { holder: null, until: 0, fence: lease!.fence }, rev).pipe(Effect.orDie);
              letGo = true;
              // The step goes on for three lock lives.
              yield* pass(3 * TTL);
            }
            return yield* Effect.fail(noModel);
          }),
      },
      (ctx) => firstNext(w).pipe(Effect.andThen(ctx.store.lease(repo, ISSUE))),
    );
    expect(letGo).toBe(true);
    expect(answer.lease).not.toBeNull();
    expect(answer.lease!.holder).toBeNull();
  });

  it("p9: one lock life after an operator's next is stopped in a step, another operator can claim the lane", async () => {
    const w = await world("check");
    fakeClock();
    let onStep = () => {};
    const inStep = new Promise<void>((resolve) => {
      onStep = resolve;
    });
    const { answer } = await run(w, toReview(w.sha), { model: () => Effect.sync(() => onStep()).pipe(Effect.andThen(Effect.never)) }, (ctx) =>
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(firstNext(w));
        yield* Effect.promise(() => inStep);
        // Long enough that the lock was renewed before the stop.
        yield* pass(2 * TTL);
        yield* Fiber.interrupt(running);
        yield* pass(TTL);
        return yield* Effect.exit(claim(w.target, SECOND, false).pipe(Effect.provideService(Store, ctx.store)));
      }),
    );
    expect(answer._tag).toBe("Success");
  });

  it("p10: stopping next while a check's command runs stops that command before its end", async () => {
    const w = await world("check");
    await run(w, toCheck, {}, () =>
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(firstNext(w));
        yield* Effect.promise(() => w.gate.started);
        yield* Fiber.interrupt(running);
        // A command that was left alone goes at its own end, and marks it.
        yield* Effect.promise(() => w.gate.gone);
      }),
    );
    expect(w.gate.finished()).toBe(false);
  });
});

/** The run p4 looks into while it goes on. */
let seenNow: Seen;
