import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Exit, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event, Lane } from "./lane.ts";
import { Lean, LeanError } from "./lean.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { built, fixed, type Next, next, say, type Target } from "./work.ts";

// The guard on the test writer's files after a cut, and where a path with non-ASCII letters is read (issue #209). Each
// test runs on a real git origin, project folder and store. Only GitHub and the model are stand-ins. What the checks, the
// reviews and the mutation step answered is put on the ledger as their events.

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
const REF = `refs/cirak/lane/${ISSUE}`;

const POSTS = "src/posts.ts";
const TAG = "src/tag.ts";
const A = "src/a.test.ts";
const B = "src/b.test.ts";
const C = "src/c.test.ts";
const ACCENT = "src/\u00e9.test.ts";
const ACCENT_BESIDE = "src/\u00e9-beside.test.ts";
const B_TEXT = "// the writer's test of the second task\n";
const OTHER = "// another lane's file\n";
const KILLER = "// the mutants step's test\n";
const WEAK = "// weakened: nothing is checked any more\n";

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

type World = { readonly root: string; readonly dir: string };
/** A file's new text; null deletes it. */
type Edits = Readonly<Record<string, string | null>>;

const write = (at: string, edits: Edits) => {
  for (const [path, text] of Object.entries(edits)) {
    if (text === null) rmSync(join(at, path));
    else {
      mkdirSync(dirname(join(at, path)), { recursive: true });
      writeFileSync(join(at, path), text);
    }
  }
};
const commit = (at: string, message: string) => {
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", message);
};

/** An origin with main, the project folder on main, and a lane at main's tip. */
const world = (): World => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-cut-guard-"));
  made.push(dir);
  const root = join(dir, "work");
  const origin = join(dir, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  // Git's default, set here so a person's own settings cannot hide a quoted name.
  for (const [key, value] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"], ["core.quotePath", "true"]] as const)
    sh(root, "config", key, value);
  write(root, { [POSTS]: "export const post = () => 0;\n" });
  commit(root, "main");
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  sh(root, "update-ref", "refs/cirak/base", "HEAD");
  sh(root, "update-ref", REF, "HEAD");
  return { root, dir };
};

const tip = (w: World) => sh(w.root, "rev-parse", REF);

/** An agent's round: a fresh copy at the lane's head, changed and committed. */
const round = (w: World, edits: Edits): string => {
  const at = join(mkdtempSync(join(w.dir, "copy-")), "copy");
  sh(w.root, "worktree", "add", "--detach", "--quiet", at, REF);
  write(at, edits);
  commit(at, "a round");
  return at;
};
/** A commit that an earlier step put on the lane. */
const land = (w: World, edits: Edits): string => {
  const sha = sh(round(w, edits), "rev-parse", "HEAD");
  sh(w.root, "update-ref", REF, sha);
  return sha;
};

const configOf = (mutation: boolean): Config =>
  ({
    ...defaults,
    rounds: 1,
    prefix: "",
    agents: { ...defaults.agents, fix: defaults.agents.build },
    tests: { run: ["true"], includes: ["**/*.test.ts"] },
    mutation: { ...defaults.mutation, on: mutation },
    checks: [{ name: "ok", run: ["true"] }],
    install: [],
    within: 60,
  }) as unknown as Config;

const forgeOf = () => {
  const no = () => Effect.die("not used in this test");
  return Forge.of({
    canonical: no,
    defaultBranch: no,
    openPr: no,
    prFor: no,
    issue: () => Effect.succeed({ number: ISSUE, title: "Notes", body: "Notes are wanted.", open: true, labels: [], url: "https://github.com/acme/web/issues/58" }),
    issues: no,
    comment: () => Effect.succeed({ url: "https://github.com/acme/web/issues/58#issuecomment-1" }),
    closeIssue: no,
    setLabel: () => Effect.void,
    pr: no,
    login: no,
    reviews: no,
    checkRuns: no,
    merge: no,
  } as unknown as Forge["Service"]);
};

/** The lane after an act, and why the act was refused; null when it was not. */
type After = { readonly lane: Lane; readonly refused: string | null };
type Hands = {
  /** Puts events on the ledger, as earlier steps did. */
  readonly keep: (...events: ReadonlyArray<unknown>) => Effect.Effect<void, unknown>;
  readonly read: () => Effect.Effect<Kept, unknown>;
  readonly built: (at: string) => Effect.Effect<After, unknown>;
  readonly fixed: (at: string) => Effect.Effect<After, unknown>;
  readonly say: (words: Parameters<typeof say>[1]) => Effect.Effect<After, unknown>;
  /** What `next` answers; null when it failed. */
  readonly next: () => Effect.Effect<Next | null, unknown>;
};

const play = (w: World, mutation: boolean, use: (h: Hands) => Effect.Effect<void, unknown>): Promise<void> => {
  const config = configOf(mutation);
  const t: Target = { repo, issue: ISSUE, root: w.root, config };
  const rules = rulesOf(config);
  const lean = Lean.of({ run: () => Effect.fail(new LeanError({ kind: "failed", why: "no model runs in this test", usd: null, usage: null })) });
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      const forge = forgeOf();
      const given = (what: unknown) =>
        (what as Effect.Effect<unknown, unknown, Store | Forge | Lean>).pipe(
          Effect.provideService(Store, store),
          Effect.provideService(Forge, forge),
          Effect.provideService(Lean, lean),
        ) as Effect.Effect<unknown, unknown>;
      const read = () => store.read(repo, ISSUE, rules) as Effect.Effect<Kept, unknown>;
      const act = (what: unknown) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(
            given(what).pipe(
              Effect.match({
                onSuccess: (): string | null => null,
                onFailure: (e): string | null => String((e as { readonly why?: unknown }).why ?? e),
              }),
            ),
          );
          return { lane: (yield* read()).lane, refused: Exit.isSuccess(exit) ? exit.value : "it crashed" };
        });
      const report = { summary: "done", deviations: [], notes: [] };
      yield* use({
        keep: (...events) =>
          Effect.gen(function* () {
            let kept = yield* read();
            for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e as Event, rules);
          }) as Effect.Effect<void, unknown>,
        read,
        built: (at) => act(built(t, at, report)),
        fixed: (at) => act(fixed(t, at, report)),
        say: (words) => act(say(t, words)),
        next: () =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(given(next(t)));
            return Exit.isSuccess(exit) ? (exit.value as Next) : null;
          }),
      });
    }).pipe(Effect.provide(layer)) as Effect.Effect<void, unknown>,
  );
};

/** An approved plan with `n` tasks, numbered in its text: one done-when line and one new Property for each. */
const planned = (n: number): ReadonlyArray<unknown> => {
  const parts = [
    { title: "Post the notes", file: POSTS },
    { title: "Pin the notes", file: "src/pin.ts" },
    { title: "Colour the notes", file: TAG },
  ].slice(0, n);
  return [
    { _tag: "Triaged", doneWhen: parts.map((p) => `${p.title} works`) },
    {
      _tag: "Planned",
      plan: `Do the work.\n\n**Tasks**\n\n${parts.map((p, i) => `${i + 1}. ${p.title}`).join("\n")}`,
      properties: parts.map((p, i) => ({
        id: `p${i + 1}`,
        when: `${p.title} is asked`,
        result: "it works",
        why: "else it is lost",
        behavior: "new",
        code: [],
        ...(n > 1 ? { task: i + 1 } : {}),
      })),
      ...(n > 1 ? { tasks: parts.map((p, i) => ({ title: p.title, criteria: [`c${i + 1}`], files: [p.file] })) } : {}),
    },
    { _tag: "PlanApproved" },
  ];
};

/** The writer's tests, one file for each task in order. Those of later tasks are taken off the lane again, and held. */
const testsWritten = (w: World, files: ReadonlyArray<readonly [path: string, text: string]>) => {
  const from = land(w, Object.fromEntries(files));
  const later = files.slice(1).map(([path]) => path);
  const sha = later.length === 0 ? from : land(w, Object.fromEntries(later.map((path) => [path, null])));
  return {
    _tag: "TestsWritten",
    sha,
    files: files.map(([path]) => path),
    checked: [],
    ...(later.length === 0 ? {} : { held: { from, tasks: later.map((path, i) => ({ task: i + 2, files: [path] })) } }),
  };
};
const THREE = [[A, "// the writer's test of the first task\n"], [B, B_TEXT], [C, "// the writer's test of the third task\n"]] as const;

const checksFailed = (w: World) => ({ _tag: "ChecksFailed", sha: tip(w), output: "it broke" });
const checksPassed = (w: World) => ({ _tag: "ChecksPassed", sha: tip(w) });
const reviewPassed = (w: World) => ({ _tag: "ReviewPassed", sha: tip(w) });

const MUTANT = `${POSTS}:1:1:abcdef`;
const mutated = (w: World, lives: boolean) => ({
  _tag: "Mutated",
  sha: tip(w),
  found: 1,
  ran: 1,
  killed: lives ? 0 : 1,
  compileErrors: 0,
  known: 0,
  survived: lives ? [{ mutant: MUTANT, mutator: "ArrowFunction", original: "() => 1", replacement: "() => undefined" }] : [],
});

/** From the checks of the first task, after the cut, to the build of the plan's third task. The mutants step writes its test at B. */
const mutantsTestThenThird = (w: World, h: Hands) =>
  Effect.gen(function* () {
    yield* h.keep(checksPassed(w), mutated(w, true));
    const sha = land(w, { [B]: KILLER });
    yield* h.keep({ _tag: "MutantsAnswered", sha, files: [B], killed: [MUTANT], cannot: [], noise: [] });
    yield* h.keep(checksPassed(w), mutated(w, false), reviewPassed(w));
    const now = yield* h.next();
    expect((yield* h.read()).lane).toMatchObject({ _tag: "Build", task: 1 });
    return now;
  });

/** The same, from the start of the lane: the owner cut the second of three tasks. */
const toThird = (w: World, h: Hands) =>
  Effect.gen(function* () {
    yield* h.keep(...planned(3), testsWritten(w, THREE));
    yield* h.keep({ _tag: "TaskBuilt" }, checksFailed(w), { _tag: "Fixed" }, checksFailed(w), { _tag: "ScopeCut", note: "Leave it out.", drop: ["c2"] }, { _tag: "Fixed" });
    return yield* mutantsTestThenThird(w, h);
  });

/** To the second of two tasks' build, with another lane's file at the path of its own test. */
const toClash = (w: World, h: Hands) =>
  Effect.gen(function* () {
    yield* h.keep(...planned(2), testsWritten(w, [THREE[0], THREE[1]]));
    land(w, { [B]: OTHER });
    yield* h.keep({ _tag: "TaskBuilt" }, checksPassed(w), reviewPassed(w));
    yield* h.next();
    const { lane, events } = yield* h.read();
    expect(lane).toMatchObject({ _tag: "Build", task: 1 });
    expect(events.at(-1)).toMatchObject({ _tag: "TestsGiven", kept: [B] });
  });

const briefIn = (now: Next | null): string => {
  expect(now?.mover).toBe("agent");
  return now?.mover === "agent" ? now.brief : "";
};
const askIn = (now: Next | null): string => {
  expect(now?.mover).toBe("person");
  return now?.mover === "person" ? now.ask : "";
};
/** The part of a brief that lists the files the agent must not change. */
const examIn = (brief: string): string => {
  const from = brief.indexOf("\n# The exam");
  const to = brief.indexOf("\n# What the last review left open", from);
  expect(from).toBeGreaterThanOrEqual(0);
  expect(to).toBeGreaterThan(from);
  return brief.slice(from, to);
};
/** One line has both 2 and 3, and that paragraph or one next to it speaks of the plan's tasks and of a cut. The words are free. */
const explainsNumbers = (brief: string): boolean => {
  const blocks = brief.split(/\n{2,}/);
  return blocks.some((block, i) => {
    const near = blocks.slice(Math.max(0, i - 1), i + 2).join("\n");
    const both = block.split("\n").some((line) => /(?<![\w-])2(?!\w)/.test(line) && /(?<![\w-])3(?!\w)/.test(line));
    return both && /\bcut/i.test(near) && /\bplan/i.test(near) && /\btasks?\b/i.test(near);
  });
};

describe("a test of the mutants step at a cut task's path", { timeout: 120_000 }, () => {
  it("p6: a later builder or fixer that changes or deletes it makes the lane wait for the owner, with the file named", async () => {
    for (const by of ["builder", "fixer"] as const) {
      for (const [how, edit] of [["changes", WEAK], ["deletes", null]] as const) {
        const which = `the ${by} ${how} it`;
        const w = world();
        await play(w, true, (h) =>
          Effect.gen(function* () {
            yield* toThird(w, h);
            if (by === "fixer") {
              expect((yield* h.built(round(w, { [TAG]: "export const tag = 1;\n" }))).lane._tag, which).toBe("Check");
              yield* h.keep(checksFailed(w));
              expect((yield* h.read()).lane, which).toMatchObject({ _tag: "Fix", task: 1 });
            }
            const at = round(w, { [TAG]: "export const tag = 2;\n", [B]: edit });
            const { lane, refused } = yield* by === "fixer" ? h.fixed(at) : h.built(at);
            expect(refused, which).toBeNull();
            expect(lane, which).toMatchObject({ _tag: "AwaitTouchedOk", files: [B] });
            expect(askIn(yield* h.next()), which).toContain(B);
          }),
        );
      }
    }
  });

  it("p7: the briefs of a later build and fix list it among the files the agent must not change", async () => {
    const w = world();
    await play(w, true, (h) =>
      Effect.gen(function* () {
        expect(examIn(briefIn(yield* toThird(w, h))), "build").toContain(B);
        yield* h.built(round(w, { [TAG]: "export const tag = 1;\n" }));
        yield* h.keep(checksFailed(w));
        const fix = yield* h.next();
        expect(fix?.step).toBe("Fix");
        expect(examIn(briefIn(fix)), "fix").toContain(B);
      }),
    );
  });

  it("the whole job: after a cut each brief explains the two numbers, and a fix that changes the mutants step's test waits for the owner once", async () => {
    const w = world();
    await play(w, true, (h) =>
      Effect.gen(function* () {
        yield* h.keep(...planned(3), testsWritten(w, THREE));
        yield* h.built(round(w, { [POSTS]: "export const post = () => 1;\n" }));
        yield* h.keep(checksFailed(w));
        yield* h.fixed(round(w, { [POSTS]: "export const post = () => 2;\n" }));
        yield* h.keep(checksFailed(w));
        expect((yield* h.say({ cut: "Leave pinning out.", drop: ["c2"] })).lane).toMatchObject({ _tag: "Fix", task: 0 });
        expect(explainsNumbers(briefIn(yield* h.next())), "first task's fix").toBe(true);
        expect((yield* h.fixed(round(w, { [POSTS]: "export const post = () => 3;\n" }))).lane._tag).toBe("Check");

        const build = briefIn(yield* mutantsTestThenThird(w, h));
        expect(explainsNumbers(build), "third task's build").toBe(true);
        expect(examIn(build)).toContain(B);
        expect((yield* h.built(round(w, { [TAG]: "export const tag = 1;\n" }))).lane._tag).toBe("Check");
        yield* h.keep(checksFailed(w));
        const fix = briefIn(yield* h.next());
        expect(explainsNumbers(fix), "third task's fix").toBe(true);
        expect(examIn(fix)).toContain(B);

        const { lane } = yield* h.fixed(round(w, { [TAG]: "export const tag = 2;\n", [B]: WEAK }));
        expect(lane).toMatchObject({ _tag: "AwaitTouchedOk", files: [B] });
        const stops = (yield* h.read()).events.flatMap((e) => ("touched" in e && e.touched ? [e.touched.files] : []));
        expect(stops).toEqual([[B]]);
      }),
    );
  });
});

describe("a build that added nothing, with its task's own test off the lane", { timeout: 120_000 }, () => {
  it("p8: the owner's approval is refused with the test's path, and the lane stays parked", async () => {
    const w = world();
    await play(w, false, (h) =>
      Effect.gen(function* () {
        yield* toClash(w, h);
        yield* h.keep({ _tag: "BuiltNothing", says: "it was all there" });
        const { lane, refused } = yield* h.say("approve");
        expect(refused).toContain(B);
        expect(lane).toMatchObject({ _tag: "Parked", from: { _tag: "Build", task: 1 } });
      }),
    );
  });
});

describe("a test file whose name has non-ASCII letters", { timeout: 120_000 }, () => {
  it("p9: a builder or a fixer that changes the writer's file makes the lane wait for the owner, with the name as it is", async () => {
    for (const by of ["builder", "fixer"] as const) {
      const w = world();
      await play(w, false, (h) =>
        Effect.gen(function* () {
          yield* h.keep(...planned(1), testsWritten(w, [[ACCENT, "// the writer's test\n"]]));
          if (by === "fixer") yield* h.keep({ _tag: "Built" }, checksFailed(w));
          const at = round(w, { [POSTS]: "export const post = () => 1;\n", [ACCENT]: WEAK });
          const { lane } = yield* by === "fixer" ? h.fixed(at) : h.built(at);
          expect(lane, by).toMatchObject({ _tag: "AwaitTouchedOk", files: [ACCENT] });
          expect(askIn(yield* h.next()), by).toContain(ACCENT);
        }),
      );
    }
  });

  it("p10: a build that adds its task's exact test in such a new file of the same folder counts as done and goes to its checks", async () => {
    const w = world();
    await play(w, false, (h) =>
      Effect.gen(function* () {
        yield* toClash(w, h);
        const { lane, refused } = yield* h.built(round(w, { "src/pin.ts": "export const pin = 1;\n", [ACCENT_BESIDE]: B_TEXT }));
        expect(refused).toBeNull();
        expect(lane).toMatchObject({ _tag: "Check", task: 1 });
      }),
    );
  });
});
