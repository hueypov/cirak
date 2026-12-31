import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Exit, Layer, Logger } from "effect";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import { type Template, templateOf } from "./git-template.ts";
import type { Event, Lane } from "./lane.ts";
import { Lean, type LeanAsk, LeanError } from "./lean.ts";
import type { Report } from "./report.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { writerForm } from "./testwriter.ts";
import { built, fixed, type Next, next, say, type Target } from "./work.ts";

// A build or fix that changes a file the test writer wrote stops for the owner (issue #22). Each test runs on a real
// git origin, project folder and store. Only GitHub and the model are stand-ins. The project is built once for each
// place a lane starts from, and copied for each test.

const made: Array<string> = [];
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.CIRAK_HOME;
  const home = mkdtempSync(join(tmpdir(), "cirak-home-"));
  made.push(home);
  process.env.CIRAK_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.CIRAK_HOME;
  else process.env.CIRAK_HOME = saved;
  made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const PR = 7;
const REF = `refs/cirak/lane/${ISSUE}`;
const BRANCH = `refs/heads/cirak-${ISSUE}`;

// The test writer's files. B's brackets are a glob that would match I, which the writer did not write.
const A = "src/a.test.ts";
const B = "src/[id].test.ts";
const FOUND = "src/found.test.ts";
const KILL = "src/kill.test.ts";
// Not the test writer's.
const I = "src/i.test.ts";
const OLD = "src/old.test.ts";
const HELPER = "src/helper.ts";
const POSTS = "src/posts.ts";

const WEAK = "// weakened: nothing is checked any more\n";
const NOTE = "The test is right: repair the code and keep the check on the second post.";
const FINDINGS = ["[bug] the second post is lost", "[bug] an empty title is taken"];

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

type Edit = string | null | { readonly text: string; readonly mode: number };
type Edits = Readonly<Record<string, Edit>>;
type World = { readonly root: string; readonly origin: string; readonly dir: string };

const write = (at: string, edits: Edits) => {
  mkdirSync(join(at, "src"), { recursive: true });
  for (const [path, edit] of Object.entries(edits)) {
    if (edit === null) rmSync(join(at, path));
    else if (typeof edit === "string") writeFileSync(join(at, path), edit);
    else {
      writeFileSync(join(at, path), edit.text);
      chmodSync(join(at, path), edit.mode);
    }
  }
};

const commit = (at: string, message: string): string => {
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", message);
  return sh(at, "rev-parse", "HEAD");
};

const tip = (w: World) => sh(w.root, "rev-parse", REF);

const worldIn = (dir: string): World => ({ root: join(dir, "work"), origin: join(dir, "origin.git"), dir });

/** In `dir`: an origin with main, the project folder on main, and a lane at main's tip. */
const project = (dir: string): void => {
  const { root, origin } = worldIn(dir);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  sh(root, "config", "user.email", "t@t");
  sh(root, "config", "user.name", "t");
  sh(root, "config", "commit.gpgsign", "false");
  write(root, { [POSTS]: "export const post = () => 0;\n", [HELPER]: "export const help = 1;\n", [OLD]: "// an older test\n", [I]: "// another older test\n" });
  commit(root, "main");
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  sh(root, "update-ref", "refs/cirak/base", "HEAD");
  sh(root, "update-ref", REF, "HEAD");
};

/** One agent's round: a fresh copy at the lane's head, changed and committed. `merge`: main is merged in first. */
const round = (w: World, edits: Edits, merge = false): { readonly at: string; readonly sha: string } => {
  const at = join(mkdtempSync(join(w.dir, "copy-")), "copy");
  sh(w.root, "worktree", "add", "--detach", "--quiet", at, tip(w));
  if (merge) {
    try {
      sh(at, "merge", "refs/cirak/base");
    } catch {
      // It conflicts, as it should: the edits resolve it.
    }
  }
  write(at, edits);
  return { at, sha: commit(at, "a round") };
};

/** Commits already on the lane when the test starts. */
const land = (w: World, edits: Edits): string => {
  const { sha } = round(w, edits);
  sh(w.root, "update-ref", REF, sha);
  return sha;
};

/** Every file of a commit, as its mode and content id. */
const treeOf = (w: World, sha: string): Record<string, string> =>
  Object.fromEntries(
    sh(w.root, "ls-tree", "-r", "-z", "--full-tree", sha)
      .split("\0")
      .filter(Boolean)
      .map((row) => {
        const [what = "", path = ""] = row.split("\t");
        return [path, what];
      }),
  );

const parentsOf = (w: World, sha: string) => sh(w.root, "rev-list", "--parents", "-n1", sha).split(" ").slice(1);

const configOf = (over: { readonly rounds?: number; readonly mutation?: boolean } = {}): Config =>
  ({
    ...defaults,
    rounds: over.rounds ?? 3,
    prefix: "",
    agents: { ...defaults.agents, fix: defaults.agents.build },
    tests: { run: ["true"], includes: ["**/*.test.ts"] },
    mutation: { ...defaults.mutation, on: over.mutation ?? false },
    checks: [{ name: "ok", run: ["true"] }],
    install: [],
    within: 60,
  }) as unknown as Config;

const forgeOf = (w: World, comments: Array<string>) => {
  const no = () => Effect.die("not used in this test");
  return Forge.of({
    canonical: no,
    defaultBranch: no,
    openPr: no,
    prFor: no,
    issue: () => Effect.succeed({ number: ISSUE, title: "Post once", body: "posts once", open: true, labels: [], url: "https://github.com/acme/web/issues/58" }),
    issues: no,
    comment: (_repo: Repo, on: number, text: string) =>
      Effect.sync(() => {
        if (on === ISSUE) comments.push(text);
        return { url: "https://github.com/acme/web/issues/58#issuecomment-1" };
      }),
    closeIssue: no,
    setLabel: () => Effect.void,
    pr: () => Effect.sync(() => ({ url: "https://github.com/acme/web/pull/7", head: sh(w.origin, "rev-parse", BRANCH), branch: `cirak-${ISSUE}`, state: "open" as const, merged: null })),
    login: no,
    reviews: no,
    checkRuns: no,
    merge: no,
  } as unknown as Forge["Service"]);
};

type Hands = {
  /** Puts events on the ledger, as earlier steps did. */
  readonly keep: (events: ReadonlyArray<Event>) => Effect.Effect<void, unknown>;
  readonly read: () => Effect.Effect<Kept, unknown>;
  /** Each answers the lane after it, moved or refused. */
  readonly built: (at: string, report?: Partial<Report>) => Effect.Effect<Lane, unknown>;
  readonly fixed: (at: string, report?: Partial<Report>) => Effect.Effect<Lane, unknown>;
  readonly say: (words: Parameters<typeof say>[1]) => Effect.Effect<Lane, unknown>;
  /** What `next` answers; null when it failed. */
  readonly next: () => Effect.Effect<Next | null, unknown>;
  readonly comments: Array<string>;
  readonly asks: Array<LeanAsk>;
};

const play = <X>(w: World, config: Config, use: (h: Hands) => Effect.Effect<X, unknown>): Promise<X> => {
  const t: Target = { repo, issue: ISSUE, root: w.root, config };
  const rules = rulesOf(config);
  const comments: Array<string> = [];
  const asks: Array<LeanAsk> = [];
  const lean = Lean.of({
    run: (ask: LeanAsk) => {
      asks.push(ask);
      return Effect.fail(new LeanError({ kind: "failed", why: "no model runs in this test", usd: null, usage: null }));
    },
  });
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      const forge = forgeOf(w, comments);
      const run = (what: Effect.Effect<unknown, unknown, Store | Forge | Lean>) =>
        Effect.exit(
          what.pipe(Effect.provideService(Store, store), Effect.provideService(Forge, forge), Effect.provideService(Lean, lean)) as Effect.Effect<unknown, unknown>,
        );
      const read = () => store.read(repo, ISSUE, rules) as Effect.Effect<Kept, unknown>;
      const then = (what: Effect.Effect<unknown, unknown, Store | Forge | Lean>) =>
        Effect.gen(function* () {
          yield* run(what);
          return (yield* read()).lane;
        });
      const full = (report: Partial<Report> = {}): Report => ({ summary: "done", deviations: [], notes: [], ...report });
      return yield* use({
        keep: (events) =>
          Effect.gen(function* () {
            let kept = yield* read();
            for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e, rules);
          }) as Effect.Effect<void, unknown>,
        read,
        built: (at, report) => then(built(t, at, full(report)) as Effect.Effect<unknown, unknown, Store | Forge | Lean>),
        fixed: (at, report) => then(fixed(t, at, full(report)) as Effect.Effect<unknown, unknown, Store | Forge | Lean>),
        say: (words) => then(say(t, words) as Effect.Effect<unknown, unknown, Store | Forge | Lean>),
        next: () =>
          Effect.gen(function* () {
            const exit = yield* run(next(t) as Effect.Effect<unknown, unknown, Store | Forge | Lean>);
            return Exit.isSuccess(exit) ? (exit.value as Next) : null;
          }),
        comments,
        asks,
      });
    }).pipe(Effect.provide(layer)) as Effect.Effect<X, unknown>,
  );
};

const list = (...events: ReadonlyArray<unknown>) => events as ReadonlyArray<Event>;
const written = (sha: string, ...files: ReadonlyArray<string>) => ({ _tag: "TestsWritten", sha, files, checked: [{ property: "p1", result: "red" }] });
const checksFailed = (w: World) => ({ _tag: "ChecksFailed", sha: tip(w), output: "posts twice" });
const checksPassed = (w: World) => ({ _tag: "ChecksPassed", sha: tip(w) });

/** To the first build: the writer's two files are on the lane. A has the executable bit and no newline at its end. */
const toBuild = (w: World, split: boolean): ReadonlyArray<Event> => {
  const sha = land(w, { [A]: { text: "// the writer's first test\r\n// it checks the second post", mode: 0o755 }, [B]: "// the writer's second test\n" });
  const task = (title: string) => ({ title, criteria: ["c1"], files: [POSTS] });
  return list(
    { _tag: "Triaged", doneWhen: ["posts once"] },
    {
      _tag: "Planned",
      plan: "Post once",
      properties: [{ id: "p1", when: "a post is made", result: "it is posted once", why: "else it posts twice", behavior: "new", code: [] }],
      ...(split ? { tasks: [task("first part"), task("second part")] } : {}),
    },
    { _tag: "PlanApproved" },
    written(sha, A, B),
  );
};

/** The file in each template and copy that holds the lane's events so far. */
const EVENTS = "events.json";
const eventsIn = (dir: string) => JSON.parse(readFileSync(join(dir, EVENTS), "utf8")) as ReadonlyArray<Event>;

const templates: Array<Template> = [];
afterAll(() => templates.forEach((template) => template.drop()));

/** A project whose lane is where `move` brings it. `move` gets the events so far and answers all of them. `from`: the lane it goes on from. */
const laneAt = (move: (w: World, before: ReadonlyArray<Event>) => ReadonlyArray<Event>, from?: Template): Template => {
  const template = templateOf((dir) => {
    if (from === undefined) project(dir);
    else from.copyTo(dir);
    writeFileSync(join(dir, EVENTS), JSON.stringify(move(worldIn(dir), from === undefined ? [] : eventsIn(dir))));
  });
  templates.push(template);
  return template;
};

const building = laneAt((w) => toBuild(w, false));
/** Past the first build, which left the writer's files alone. */
const checking = laneAt((w, before) => {
  land(w, { [POSTS]: "export const post = () => 1;\n" });
  return list(...before, { _tag: "Built" });
}, building);

/** Where a test's lane can start. The last four are a fix round of each kind. */
const STARTS = {
  build: building,
  "build of the first task": laneAt((w) => toBuild(w, true)),
  check: checking,
  checks: laneAt((w, before) => list(...before, checksFailed(w)), checking),
  ci: laneAt((w, before) => {
    sh(w.root, "push", "-q", "origin", `${tip(w)}:${BRANCH}`);
    return list(...before, checksPassed(w), { _tag: "ReviewPassed", sha: tip(w) }, { _tag: "Published", pr: PR }, { _tag: "CiFailed", sha: tip(w), output: "red on Linux" });
  }, checking),
  main: laneAt((w, before) => {
    write(w.root, { [POSTS]: "export const post = () => 9;\n" });
    commit(w.root, "main moves");
    sh(w.root, "push", "-q", "origin", "main");
    sh(w.root, "update-ref", "refs/cirak/base", "HEAD");
    return list(...before, { _tag: "MainConflicts", files: [POSTS] });
  }, checking),
  review: laneAt((w, before) => {
    const reviewed = [checksPassed(w), { _tag: "ReviewFailed", sha: tip(w), findings: FINDINGS }];
    return list(...before, ...reviewed, written(land(w, { [FOUND]: "// the finding's test\n" }), FOUND));
  }, checking),
} satisfies Record<string, Template>;

/** The test's own copy of a project whose lane is at `start`, and the events that brought it there. */
const world = (start: keyof typeof STARTS): World & { readonly events: ReadonlyArray<Event> } => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-touched-"));
  made.push(dir);
  STARTS[start].copyTo(dir);
  return { ...worldIn(dir), events: eventsIn(dir) };
};

const fixing = { [POSTS]: "export const post = () => 2;\n" };
const again = { [POSTS]: "export const post = () => 3;\n" };

const briefIn = (now: Next | null): string => {
  expect(now?.mover).toBe("agent");
  return now?.mover === "agent" ? now.brief : "";
};
const askIn = (now: Next | null): string => {
  expect(now?.mover).toBe("person");
  return now?.mover === "person" ? now.ask : "";
};
const times = (text: string, part: string) => text.split(part).length - 1;

describe("a build or fix that changes the test writer's files", { timeout: 120_000 }, () => {
  it("p1: a build that changes a file the test writer wrote waits for the owner, with the build's commit as the lane's head", async () => {
    for (const which of ["whole plan", "first task", "last task"] as const) {
      const w = world(which === "whole plan" ? "build" : "build of the first task");
      await play(w, configOf(), (h) =>
        Effect.gen(function* () {
          yield* h.keep(w.events);
          if (which === "last task") {
            land(w, { [HELPER]: "export const help = 2;\n" });
            yield* h.keep(list({ _tag: "TaskBuilt" }, checksPassed(w), { _tag: "ReviewPassed", sha: tip(w) }));
          }
          expect((yield* h.read()).lane._tag, which).toBe("Build");
          const work = round(w, { ...fixing, [A]: WEAK });
          expect((yield* h.built(work.at))._tag, which).toBe("AwaitTouchedOk");
          expect(tip(w), which).toBe(work.sha);
          expect((yield* h.next())?.mover, which).toBe("person");
        }),
      );
    }
  });

  it("p2: every kind of fix that changes a file from the tests written first waits for the owner, with the fix's commit as the lane's head", async () => {
    for (const kind of ["review", "checks", "ci", "main"] as const) {
      const w = world(kind);
      await play(w, configOf(), (h) =>
        Effect.gen(function* () {
          yield* h.keep(w.events);
          expect((yield* h.read()).lane._tag, kind).toBe("Fix");
          const work = round(w, { ...fixing, [A]: WEAK }, kind === "main");
          expect((yield* h.fixed(work.at))._tag, kind).toBe("AwaitTouchedOk");
          expect(tip(w), kind).toBe(work.sha);
          if (kind === "ci") expect(sh(w.origin, "rev-parse", BRANCH)).toBe(work.sha);
          expect((yield* h.next())?.mover, kind).toBe("person");
        }),
      );
    }
  });

  it("p3: a later round that changes a test written for an earlier review or for a mutant waits for the owner", async () => {
    for (const from of ["review", "mutant"] as const) {
      const w = world(from === "review" ? "review" : "check");
      await play(w, configOf({ mutation: from === "mutant" }), (h) =>
        Effect.gen(function* () {
          yield* h.keep(w.events);
          if (from === "review") {
            land(w, fixing);
            yield* h.keep(list({ _tag: "Fixed" }, checksFailed(w)));
          } else {
            yield* h.keep(list(checksPassed(w), mutated(w, true)));
            yield* h.keep(list(killedBy(land(w, { [KILL]: "// the mutant's test\n" })), checksFailed(w)));
          }
          expect((yield* h.read()).lane._tag, from).toBe("Fix");
          const work = round(w, { ...again, [from === "review" ? FOUND : KILL]: WEAK });
          expect((yield* h.fixed(work.at))._tag, from).toBe("AwaitTouchedOk");
        }),
      );
    }
  });

  it("p4: naming the changed test in the deviations does not let a build or fix through", async () => {
    const report = { deviations: [`${A}: changed, because the test was wrong`] };
    for (const step of ["build", "checks", "review"] as const) {
      const w = world(step);
      await play(w, configOf(), (h) =>
        Effect.gen(function* () {
          yield* h.keep(w.events);
          const work = round(w, { ...fixing, [A]: WEAK });
          const lane = yield* step === "build" ? h.built(work.at, report) : h.fixed(work.at, report);
          expect(lane._tag, step).toBe("AwaitTouchedOk");
        }),
      );
    }
  });

  it("p5: the question names the one changed test and none of the other files, and the issue comment names none", async () => {
    const w = world("checks");
    await play(w, configOf(), (h) =>
      Effect.gen(function* () {
        yield* h.keep(w.events);
        // B read as a glob would also match I, which the writer did not write.
        const work = round(w, { ...fixing, [B]: WEAK, [I]: "// changed\n", [HELPER]: "export const help = 2;\n" });
        expect((yield* h.fixed(work.at))._tag).toBe("AwaitTouchedOk");
        const comment = h.comments.join("\n");
        const ask = askIn(yield* h.next());
        expect(ask).toContain(B);
        for (const other of [A, I, HELPER, POSTS]) expect(ask).not.toContain(other);
        expect(comment).toMatch(/fix saved/i);
        for (const file of [A, B, I, HELPER, POSTS]) expect(comment).not.toContain(file);
      }),
    );
  });

  it("p6: a build or fix that changes only a helper and a test the writer did not write goes on to the checks", async () => {
    for (const step of ["build", "checks", "review"] as const) {
      const w = world(step);
      await play(w, configOf(), (h) =>
        Effect.gen(function* () {
          yield* h.keep(w.events);
          const work = round(w, { ...fixing, [HELPER]: "export const help = 2;\n", [OLD]: "// changed\n" });
          const lane = yield* step === "build" ? h.built(work.at) : h.fixed(work.at);
          expect(lane._tag, step).toBe("Check");
          expect(tip(w), step).toBe(work.sha);
        }),
      );
    }
  });

  it("p7: the owner's yes sends the kept work to the checks, and the test writer does not run", async () => {
    const w = world("review");
    await play(w, configOf(), (h) =>
      Effect.gen(function* () {
        yield* h.keep(w.events);
        const work = round(w, { ...fixing, [A]: WEAK });
        expect((yield* h.fixed(work.at))._tag).toBe("AwaitTouchedOk");
        const before = (yield* h.read()).events.length;
        expect((yield* h.say("approve"))._tag).toBe("Check");
        expect(tip(w)).toBe(work.sha);
        // The checks run for real here; the review after them has no model, so the lane ends parked.
        yield* h.next();
        const after = (yield* h.read()).events.slice(before);
        expect(after).toContainEqual(expect.objectContaining({ _tag: "ChecksPassed", clean: true, sha: work.sha }));
        expect(after.map((e) => e._tag)).not.toContain("TestsWritten");
        expect(h.asks.filter((ask) => ask.form === writerForm)).toEqual([]);
      }),
    );
  });

  it("p8: after the owner's yes, a next fix that leaves that test alone goes on to the checks", async () => {
    const w = world("checks");
    await play(w, configOf(), (h) =>
      Effect.gen(function* () {
        yield* h.keep(w.events);
        expect((yield* h.fixed(round(w, { ...fixing, [A]: WEAK }).at))._tag).toBe("AwaitTouchedOk");
        expect((yield* h.say("approve"))._tag).toBe("Check");
        yield* h.keep(list(checksFailed(w)));
        const second = round(w, again);
        expect((yield* h.fixed(second.at))._tag).toBe("Check");
        expect(tip(w)).toBe(second.sha);
      }),
    );
  });

  it("p9: a send-back puts each changed or deleted test back exactly, in one new commit on top of the kept work", async () => {
    for (const kind of ["checks", "ci"] as const) {
      const w = world(kind);
      await play(w, configOf(), (h) =>
        Effect.gen(function* () {
          yield* h.keep(w.events);
          const before = treeOf(w, tip(w));
          const work = round(w, { ...fixing, [A]: { text: WEAK, mode: 0o644 }, [B]: null, [I]: "// changed\n", [HELPER]: null, "src/new.ts": "export {};\n" });
          expect((yield* h.fixed(work.at))._tag, kind).toBe("AwaitTouchedOk");
          yield* h.say({ changes: NOTE });
          const now = yield* h.next();
          expect(now?.step, kind).toBe("Fix");
          const head = tip(w);
          expect(parentsOf(w, head), kind).toEqual([work.sha]);
          expect(before[A]).toMatch(/^100755 /);
          expect(treeOf(w, head), kind).toEqual({ ...treeOf(w, work.sha), [A]: before[A], [B]: before[B] });
          if (kind === "ci") expect(sh(w.origin, "rev-parse", BRANCH)).toBe(head);
        }),
      );
    }
  });

  it("p10: after a review's fix is sent back, the fixer's brief holds the note, the files put back and the open findings", async () => {
    const w = world("review");
    await play(w, configOf(), (h) =>
      Effect.gen(function* () {
        yield* h.keep(w.events);
        expect((yield* h.fixed(round(w, { ...fixing, [A]: WEAK }).at))._tag).toBe("AwaitTouchedOk");
        yield* h.say({ changes: NOTE });
        const brief = briefIn(yield* h.next());
        expect(brief).toContain(NOTE);
        for (const finding of FINDINGS) expect(brief).toContain(finding);
        // A and B are the same round's files, so every list of the exam has both. Only A was put back.
        expect(times(brief, A)).toBeGreaterThan(times(brief, B));
      }),
    );
  });

  it("p11: a weakened test is sent back once, and the next fix, which changes only the code, goes on to the checks", async () => {
    const w = world("checks");
    await play(w, configOf(), (h) =>
      Effect.gen(function* () {
        yield* h.keep(w.events);
        const writers = treeOf(w, tip(w))[A];
        const first = round(w, { ...fixing, [A]: WEAK, [HELPER]: "export const help = 2;\n" });
        expect((yield* h.fixed(first.at, { deviations: [`${A}: changed so the checks pass`] }))._tag).toBe("AwaitTouchedOk");
        const ask = askIn(yield* h.next());
        expect(ask).toContain(A);
        expect(ask).not.toContain(B);
        yield* h.say({ changes: NOTE });
        const brief = briefIn(yield* h.next());
        expect(brief).toContain(NOTE);
        expect(brief).toContain(A);
        expect(parentsOf(w, tip(w))).toEqual([first.sha]);
        expect(treeOf(w, tip(w))[A]).toBe(writers);
        const second = round(w, again);
        expect((yield* h.fixed(second.at))._tag).toBe("Check");
        expect(tip(w)).toBe(second.sha);
      }),
    );
  });

  it("p12: a send-back starts its fix round even when the rounds are spent or the fixing has stalled", async () => {
    for (const why of ["spent", "stalled"] as const) {
      const w = world("checks");
      await play(w, configOf({ rounds: why === "spent" ? 1 : 10 }), (h) =>
        Effect.gen(function* () {
          yield* h.keep(w.events);
          if (why === "stalled") {
            // The third failed check in a row stalls the lane; the owner gives it one more round.
            const failed = checksFailed(w);
            yield* h.keep(list({ _tag: "Fixed" }, failed, { _tag: "Fixed" }, failed));
            expect((yield* h.read()).lane._tag).toBe("Parked");
            yield* h.keep(list({ _tag: "Resumed" }));
          }
          const writers = treeOf(w, tip(w))[A];
          expect((yield* h.fixed(round(w, { ...fixing, [A]: WEAK }).at))._tag, why).toBe("AwaitTouchedOk");
          yield* h.say({ changes: NOTE });
          const now = yield* h.next();
          expect(now?.step, why).toBe("Fix");
          expect(now?.mover, why).toBe("agent");
          expect(treeOf(w, tip(w))[A], why).toBe(writers);
          expect((yield* h.read()).events.filter((e) => e._tag === "Stuck"), why).toEqual([]);
        }),
      );
    }
  });

  it("p13: the builder's and the fixer's brief list the test writer's files from every round as the exam", async () => {
    const examIn = (brief: string) => {
      const from = brief.indexOf("\n# The exam");
      const to = brief.indexOf("\n# What the last review left open", from);
      expect(from).toBeGreaterThanOrEqual(0);
      expect(to).toBeGreaterThan(from);
      return brief.slice(from, to);
    };

    const b = world("build of the first task");
    await play(b, configOf(), (h) =>
      Effect.gen(function* () {
        yield* h.keep(b.events);
        yield* h.keep(list({ _tag: "TaskBuilt" }, checksPassed(b), { _tag: "ReviewFailed", sha: tip(b), findings: FINDINGS }));
        yield* h.keep(list(written(land(b, { [FOUND]: "// the finding's test\n" }), FOUND)));
        yield* h.keep(list({ _tag: "Fixed" }, checksPassed(b), { _tag: "ReviewPassed", sha: tip(b) }));
        const now = yield* h.next();
        expect(now?.step).toBe("Build");
        const exam = examIn(briefIn(now));
        for (const file of [A, B, FOUND]) expect(exam).toContain(file);
      }),
    );

    const f = world("check");
    await play(f, configOf({ mutation: true }), (h) =>
      Effect.gen(function* () {
        yield* h.keep(f.events);
        yield* h.keep(list(checksPassed(f), mutated(f, false), { _tag: "ReviewFailed", sha: tip(f), findings: FINDINGS }));
        yield* h.keep(list(written(land(f, { [FOUND]: "// the finding's test\n" }), FOUND)));
        yield* h.keep(list({ _tag: "Fixed" }, checksPassed(f), mutated(f, true)));
        yield* h.keep(list(killedBy(land(f, { [KILL]: "// the mutant's test\n" })), checksFailed(f)));
        const now = yield* h.next();
        expect(now?.step).toBe("Fix");
        const exam = examIn(briefIn(now));
        for (const file of [A, B, FOUND, KILL]) expect(exam).toContain(file);
      }),
    );
  });

  it("p14: a lane parked because the files could not be put back returns to that step, with or without a recheck", async () => {
    for (const words of ["resume", "recheck"] as const) {
      const w = world("checks");
      await play(w, configOf(), (h) =>
        Effect.gen(function* () {
          yield* h.keep(w.events);
          const writers = treeOf(w, tip(w))[A];
          const work = round(w, { ...fixing, [A]: WEAK });
          expect((yield* h.fixed(work.at))._tag, words).toBe("AwaitTouchedOk");
          yield* h.say({ changes: NOTE });
          // The lane's commits cannot be found, so nothing can be put on top of them.
          sh(w.root, "update-ref", "-d", REF);
          yield* h.next();
          expect((yield* h.read()).lane._tag, words).toBe("Parked");
          sh(w.root, "update-ref", REF, work.sha);
          const before = (yield* h.read()).events.length;
          expect((yield* h.say(words))._tag, words).toBe("PutBack");
          const now = yield* h.next();
          expect(now?.step, words).toBe("Fix");
          expect(treeOf(w, tip(w))[A], words).toBe(writers);
          const after = (yield* h.read()).events.slice(before).map((e) => e._tag);
          expect(after, words).not.toContain("ChecksPassed");
          expect(after, words).not.toContain("ChecksFailed");
        }),
      );
    }
  });

  it("p15: the fix round after a send-back offers no follow-up into the builder's old chat", async () => {
    const w = world("checks");
    await play(w, configOf(), (h) =>
      Effect.gen(function* () {
        yield* h.keep(w.events);
        // An ordinary fix on the same model does offer it, so its absence below is the send-back's doing.
        const usual = yield* h.next();
        expect(usual?.mover === "agent" && usual.followUp?.chatOf).toBe("Build");
        expect((yield* h.fixed(round(w, { ...fixing, [A]: WEAK }).at))._tag).toBe("AwaitTouchedOk");
        yield* h.say({ changes: NOTE });
        const now = yield* h.next();
        expect(now?.step).toBe("Fix");
        expect(now?.mover).toBe("agent");
        expect(now?.mover === "agent" ? now.followUp : "not an agent's step").toBeUndefined();
      }),
    );
  });
});

const MUTANT = `${POSTS}:1:1:abcdef`;

/** The mutation step at the lane's head, with one mutant alive or none. */
function mutated(w: World, lives: boolean) {
  return {
    _tag: "Mutated",
    sha: tip(w),
    found: 1,
    ran: 1,
    killed: lives ? 0 : 1,
    compileErrors: 0,
    known: 0,
    survived: lives ? [{ mutant: MUTANT, mutator: "ArrowFunction", original: "() => 1", replacement: "() => undefined" }] : [],
  };
}

/** The writer's test for that mutant, on the lane at `sha`. */
function killedBy(sha: string) {
  return { _tag: "MutantsAnswered", sha, files: [KILL], killed: [MUTANT], cannot: [], noise: [] };
}
