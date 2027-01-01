import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Exit, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { criteriaOf } from "./criteria.ts";
import { Forge, type Repo } from "./forge.ts";
import { eventOfPlan } from "./intake.ts";
import type { Event, Lane } from "./lane.ts";
import { Lean, type LeanAsk, LeanError } from "./lean.ts";
import { reviewForm } from "./review.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { writerForm } from "./testwriter.ts";
import { built, fixed, type Next, next, say, type Target } from "./work.ts";

// A task of a split plan passes as built only with its own test on the lane, and the paths that stop the lane are the
// paths its agents are told about (issue #191). Each test runs on a real git origin, project folder and store, with real
// check commands. Only GitHub and the model are stand-ins.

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
const PIN = "src/pin.ts";
const TAG = "src/tag.ts";
const A = "src/a.test.ts";
const B = "src/b.test.ts";
const C = "src/c.test.ts";
/** Where a builder adds the second task's test when another file is at its path. */
const BESIDE = "src/b-beside.test.ts";

const testOf = (title: string, name: string, from: string) =>
  `import { ${name} } from "./${from}";\nimport { it } from "vitest";\nit("${title}", () => void ${name});\n`;
const A_TEXT = testOf("p1 works", "postOnce", "posts.ts");
const B_TEXT = testOf("p2 works", "pin", "pin.ts");
const C_TEXT = testOf("p3 works", "tag", "tag.ts");
/** Another lane's file. It compiles on main and on the lane, so no check speaks of it. */
const OTHER = testOf("someone else's test of posting", "post", "posts.ts");

/** Not what the first task's test needs. */
const WRONG = "export const post = () => 5;\n";
const POSTED = "export const post = () => 1;\nexport const postOnce = () => 1;\n";
const PINNED = "export const pin = () => 1;\n";

/** Every name a test file imports from a source file that does not export it. */
const MISSING = String.raw`
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = join(process.cwd(), "src");
const tests = readdirSync(dir).filter((f) => f.endsWith(".test.ts"));
const missingIn = (f) =>
  [...readFileSync(join(dir, f), "utf8").matchAll(/import \{ (\w+) \} from "\.\/([\w.]+)"/g)]
    .filter(([, name, from]) => !existsSync(join(dir, from)) || !readFileSync(join(dir, from), "utf8").includes("export const " + name + " "))
    .map(([, name, from]) => "src/" + f + " needs " + name + " from " + from);
`;
/** The repo's typecheck: red when a test file imports a name no source file exports. */
const TYPES = `${MISSING}
const missing = tests.flatMap(missingIn);
console.log(missing.join("\\n"));
process.exit(missing.length ? 1 : 0);
`;
/** The repo's test command, with vitest's report: a file that misses a name does not load. */
const RUNNER = `${MISSING}
const testResults = tests.map((f) => {
  const name = join(dir, f);
  if (missingIn(f).length) return { name, status: "failed", message: "The requested module does not provide an export: " + missingIn(f)[0], assertionResults: [] };
  const titles = [...readFileSync(name, "utf8").matchAll(/it\\("([^"]+)"/g)].map((m) => m[1]);
  return { name, status: "passed", message: "", assertionResults: titles.map((title) => ({ ancestorTitles: [], title, fullName: title, status: "passed", failureMessages: [] })) };
});
writeFileSync(process.argv[2], JSON.stringify({ testResults }));
`;

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

type World = { readonly root: string; readonly dir: string };
type Edits = Readonly<Record<string, string>>;

const write = (at: string, edits: Edits) => {
  for (const [path, text] of Object.entries(edits)) {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), text);
  }
};
const commit = (at: string, message: string) => {
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", message);
};

/** An origin with main, the project folder on main, and the two commands outside both. */
const world = (): World => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-own-test-"));
  made.push(dir);
  const root = join(dir, "work");
  const origin = join(dir, "origin.git");
  writeFileSync(join(dir, "types.mjs"), TYPES);
  writeFileSync(join(dir, "runner.mjs"), RUNNER);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  for (const [key, value] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]] as const) sh(root, "config", key, value);
  write(root, { [POSTS]: "export const post = () => 0;\n" });
  commit(root, "main");
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  sh(root, "update-ref", "refs/cirak/base", "HEAD");
  return { root, dir };
};

/** Another lane's work, merged on origin's main. */
const mergeElsewhere = (w: World, edits: Edits) => {
  write(w.root, edits);
  commit(w.root, "another lane's work");
  sh(w.root, "push", "-q", "origin", "main");
};

/** A file's exact text at the lane's head. */
const textOn = (w: World, path: string): string => execFileSync("git", ["-C", w.root, "show", `${REF}:${path}`], { encoding: "utf8" });

/** An agent's own copy, at the lane's head. */
const copy = (w: World): string => {
  const at = join(mkdtempSync(join(w.dir, "copy-")), "copy");
  sh(w.root, "worktree", "add", "--detach", "--quiet", at, REF);
  return at;
};
/** An agent's round: its copy, changed and committed. */
const round = (w: World, edits: Edits): string => {
  const at = copy(w);
  write(at, edits);
  commit(at, "a round");
  return at;
};

const configOf = (w: World, rounds: number): Config =>
  ({
    ...defaults,
    rounds,
    prefix: "",
    tests: { run: [process.execPath, join(w.dir, "runner.mjs"), "{out}"], includes: ["**/*.test.ts"] },
    mutation: { ...defaults.mutation, on: false },
    checks: [{ name: "types", run: [process.execPath, join(w.dir, "types.mjs")] }],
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
    issue: () => Effect.succeed({ number: ISSUE, title: "Post once", body: "posts once", open: true, labels: [], url: "https://github.com/acme/web/issues/58" }),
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
/** What the model answers, in order: the writer's forms and the reviewer's sheets. */
type Model = { readonly drafts: ReadonlyArray<unknown>; readonly sheets?: ReadonlyArray<unknown>; readonly rounds?: number };

const play = (w: World, model: Model, use: (h: Hands) => Effect.Effect<void, unknown>): Promise<void> => {
  const config = configOf(w, model.rounds ?? 3);
  const t: Target = { repo, issue: ISSUE, root: w.root, config };
  const rules = rulesOf(config);
  const drafts = [...model.drafts];
  const sheets = [...(model.sheets ?? [])];
  const lean = Lean.of({
    run: (ask: LeanAsk) => {
      const form = ask.form === writerForm ? drafts.shift() : ask.form === reviewForm ? sheets.shift() : undefined;
      return form === undefined
        ? Effect.fail(new LeanError({ kind: "failed", why: "this stand-in has no more answers", usd: null, usage: null }))
        : Effect.succeed({ session: "s1", form, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 });
    },
  });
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

/** An approved plan with `n` tasks: one done-when line and one new Property for each. */
const planned = (n: number): ReadonlyArray<unknown> => {
  const parts = [
    { title: "post", file: POSTS },
    { title: "pin", file: PIN },
    { title: "tag", file: TAG },
  ].slice(0, n);
  return [
    { _tag: "Triaged", doneWhen: parts.map((p) => `${p.title} works`) },
    {
      _tag: "Planned",
      plan: "Build each part.",
      properties: parts.map((p, i) => ({
        id: `p${i + 1}`,
        when: `${p.title} is used`,
        result: "it works",
        why: "else it is lost",
        behavior: "new",
        code: [],
        task: i + 1,
      })),
      tasks: parts.map((p, i) => ({ title: p.title, criteria: [`c${i + 1}`], files: [p.file] })),
    },
    { _tag: "PlanApproved" },
  ];
};

/** The writer's form: file i holds the test of Property i. */
const draft = (...files: ReadonlyArray<readonly [path: string, text: string]>) => ({
  files: files.map(([path, text]) => ({ path, text })),
  answers: files.map(([file], i) => ({ property: `p${i + 1}`, kind: "test", file, name: `p${i + 1} works`, why: null })),
  plants: [],
  gaps: [],
});
const two = draft([A, A_TEXT], [B, B_TEXT]);

const passing = (...ids: ReadonlyArray<string>) => ({
  rows: ids.map((id) => ({ id, grade: "pass", where: [{ file: POSTS, first: 1, last: 1 }], says: "read the line", limit: null })),
  findings: [],
  skipped: [],
  gaps: [],
});

const passes = (kept: Kept) => kept.events.filter((e) => e._tag === "ChecksPassed").length;
const briefIn = (now: Next | null): string => (now?.mover === "agent" ? now.brief : "");
const followUpIn = (now: Next | null): string => (now?.mover === "agent" ? (now.followUp?.message ?? "") : "");

/** The brief names `path`, and that paragraph or the one next to it says that a change stops the lane. The words are free. */
const warnsOf = (brief: string, path: string): boolean => {
  const blocks = brief.split(/\n{2,}/);
  return blocks.some((block, i) => block.includes(path) && /\bstops?\b.*\b(lane|owner)\b|\blane\b.*\bstops?\b/i.test(blocks.slice(Math.max(0, i - 1), i + 2).join("\n")));
};

/** To the second task's build, with another lane's file at the path of its test. */
const toSecondBuild = (w: World, h: Hands) =>
  Effect.gen(function* () {
    yield* h.keep(...planned(2));
    expect((yield* h.next())?.step).toBe("Build");
    expect((yield* h.built(round(w, { [POSTS]: POSTED }))).lane._tag).toBe("Check");
    mergeElsewhere(w, { [B]: OTHER });
    expect((yield* h.next())?.step).toBe("Build");
    expect((yield* h.read()).lane).toMatchObject({ _tag: "Build", task: 1 });
    expect(textOn(w, B)).toBe(OTHER);
  });
const CLASH: Model = { drafts: [two], sheets: [passing("c1")] };

describe("a task's own test, when another file is at its path", { timeout: 120_000 }, () => {
  it("p10: the second task's builder that commits nothing is refused with the test's path, and the lane stays at its build", async () => {
    const w = world();
    await play(w, CLASH, (h) =>
      Effect.gen(function* () {
        yield* toSecondBuild(w, h);
        const { lane, refused } = yield* h.built(copy(w));
        expect(lane).toMatchObject({ _tag: "Build", task: 1 });
        expect(refused).toContain(B);
      }),
    );
  });

  it("p11: a commit without the test, or with a changed copy of it, is refused with the test's path, and the lane stays at that build", async () => {
    const w = world();
    const tries: Readonly<Record<string, Edits>> = {
      "no test": { [PIN]: PINNED },
      "a changed copy": { [PIN]: PINNED, [BESIDE]: B_TEXT.replace("void pin", "undefined") },
      "a copy with one line more": { [PIN]: PINNED, [BESIDE]: `${B_TEXT}// more\n` },
      "a copy the test command does not cover": { [PIN]: PINNED, "src/b-beside.txt": B_TEXT },
      "a copy in another folder": { [PIN]: PINNED, "lib/b.test.ts": B_TEXT },
    };
    await play(w, CLASH, (h) =>
      Effect.gen(function* () {
        yield* toSecondBuild(w, h);
        for (const [which, edits] of Object.entries(tries)) {
          const { lane, refused } = yield* h.built(round(w, edits));
          expect(lane, which).toMatchObject({ _tag: "Build", task: 1 });
          expect(refused, which).toContain(B);
        }
      }),
    );
  });

  it("p12: a commit with the test unchanged in a new test file of the same folder counts as built and goes to its checks", async () => {
    const w = world();
    await play(w, CLASH, (h) =>
      Effect.gen(function* () {
        yield* toSecondBuild(w, h);
        const { lane, refused } = yield* h.built(round(w, { [PIN]: PINNED, [BESIDE]: B_TEXT }));
        expect(refused).toBeNull();
        expect(lane).toMatchObject({ _tag: "Check", task: 1 });
        yield* h.next();
        expect(passes(yield* h.read())).toBe(2);
      }),
    );
  });

  it("p13: a recheck of the parked build is refused with the test's path while the test is off the lane, and the lane stays parked", async () => {
    const w = world();
    await play(w, CLASH, (h) =>
      Effect.gen(function* () {
        yield* toSecondBuild(w, h);
        yield* h.keep({ _tag: "Stuck", reason: "the builder could not go on" });
        const off = yield* h.say("recheck");
        expect(off.lane).toMatchObject({ _tag: "Parked", from: { _tag: "Build", task: 1 } });
        expect(off.refused).toContain(B);
        // The owner finishes the build by hand, with the test: now the same words go on.
        const head = sh(round(w, { [PIN]: PINNED, [BESIDE]: B_TEXT }), "rev-parse", "HEAD");
        sh(w.root, "update-ref", REF, head);
        const on = yield* h.say("recheck");
        expect(on.refused).toBeNull();
        expect(on.lane).toMatchObject({ _tag: "Check", task: 1 });
      }),
    );
  });

  it("p17: the fix brief of that task names the path and says a change there stops the lane", async () => {
    const w = world();
    await play(w, CLASH, (h) =>
      Effect.gen(function* () {
        yield* toSecondBuild(w, h);
        // The test is there, but not what it needs, so the checks fail.
        yield* h.built(round(w, { [BESIDE]: B_TEXT }));
        const now = yield* h.next();
        expect((yield* h.read()).lane).toMatchObject({ _tag: "Fix", task: 1 });
        expect(warnsOf(briefIn(now), B)).toBe(true);
      }),
    );
  });
});

describe("the path of a later task's test", { timeout: 120_000 }, () => {
  it("p14: the build and fix briefs of an earlier task name the path and say a change there stops the lane", async () => {
    const w = world();
    await play(w, { drafts: [two] }, (h) =>
      Effect.gen(function* () {
        yield* h.keep(...planned(2));
        const build = yield* h.next();
        expect(build?.step).toBe("Build");
        expect(warnsOf(briefIn(build), B), "build").toBe(true);
        yield* h.built(round(w, { [POSTS]: WRONG }));
        const fix = yield* h.next();
        expect(fix?.step).toBe("Fix");
        expect(warnsOf(briefIn(fix), B), "fix").toBe(true);
        expect(warnsOf(followUpIn(fix), B), "fix in the build's chat").toBe(true);
      }),
    );
  });

  it("p15: a file that a builder or a fixer of an earlier task adds at the path makes the lane wait for the owner", async () => {
    for (const by of ["builder", "fixer"] as const) {
      const w = world();
      await play(w, { drafts: [two] }, (h) =>
        Effect.gen(function* () {
          yield* h.keep(...planned(2));
          yield* h.next();
          if (by === "fixer") {
            yield* h.built(round(w, { [POSTS]: WRONG }));
            expect((yield* h.next())?.step).toBe("Fix");
          }
          const at = round(w, { [POSTS]: POSTED, [B]: OTHER });
          const { lane } = yield* by === "fixer" ? h.fixed(at) : h.built(at);
          expect(lane, by).toMatchObject({ _tag: "AwaitTouchedOk", files: [B] });
          expect((yield* h.next())?.mover, by).toBe("person");
        }),
      );
    }
  });

  it("p16: once the owner cut the later task, a file added at the path goes to the checks without asking the owner", async () => {
    const w = world();
    const three = draft([A, A_TEXT], [B, B_TEXT], [C, C_TEXT]);
    await play(w, { drafts: [three], sheets: [passing("c1")], rounds: 0 }, (h) =>
      Effect.gen(function* () {
        yield* h.keep(...planned(3));
        yield* h.next();
        // With no fix rounds, the first failed check stops the lane for the owner.
        yield* h.built(round(w, { [POSTS]: WRONG }));
        expect((yield* h.next())?.step).toBe("Parked");
        expect((yield* h.say({ cut: "Leave pinning out.", drop: ["c2"] })).lane._tag).toBe("Fix");
        expect((yield* h.fixed(round(w, { [POSTS]: POSTED, [B]: OTHER }))).lane).toMatchObject({ _tag: "Check", task: 0 });
        // The checks and the review pass, and the task after the cut one starts.
        expect((yield* h.next())?.step).toBe("Build");
        expect(passes(yield* h.read())).toBe(1);
        expect(textOn(w, C)).toBe(C_TEXT);
      }),
    );
  });
});

describe("the whole job", { timeout: 120_000 }, () => {
  it("the whole job: each agent is told its own task, and the second task passes only with its own test", async () => {
    const w = world();
    const NAMES = ["export declare const postOnce: () => number;", "export declare const pin: () => number;"] as const;
    const lines = ["post works", "pin works"] as const;
    const criteria = criteriaOf([...lines]);
    const form = {
      size: { small: false, why: "It has two parts." },
      plan: "Post once, then pin.",
      files: [{ path: POSTS, new: false }, { path: PIN, new: true }],
      covers: criteria.map((c) => ({ criterion: c.id, by: "its own part" })),
      properties: lines.map((line, i) => ({ when: `${line} is asked`, result: "it is so", why: "else it is lost", behavior: "new", code: [], tool: "test", task: i + 1 })),
      noTestsWhy: null,
      api: null,
      exam: [],
      doneWhen: criteria.map(({ id, text }) => ({ id, text })),
      tasks: [
        { title: "post", criteria: ["c1"], files: [POSTS], api: NAMES[0] },
        { title: "pin", criteria: ["c2"], files: [PIN], api: NAMES[1] },
      ],
      questions: [],
      gaps: [],
      pointers: [],
      jobs: [],
    };
    const read = eventOfPlan(form, criteria, false, { exists: (path) => path === POSTS, isRule: () => false });
    if (!("event" in read) || read.event._tag !== "Planned") throw new Error(`the plan was refused: ${JSON.stringify(read)}`);
    const event = read.event;
    for (const n of [1, 2]) expect(event.plan.split("\n").find((line) => line.startsWith(`- p${n} `))).toMatch(new RegExp(`\\btask ${n}\\b`, "i"));

    /** What the first task's builder and fixer see: their own names, not the second's, and the path kept for later. */
    const seesFirstOnly = (brief: string, who: string) => {
      expect(brief, who).toContain(NAMES[0]);
      expect(brief, who).not.toContain(NAMES[1]);
      // The plan's text lists every Property, so only the data of the Properties is looked at.
      expect(brief, who).not.toMatch(/"id":\s*"p2"/);
      expect(warnsOf(brief, B), who).toBe(true);
    };

    await play(w, CLASH, (h) =>
      Effect.gen(function* () {
        yield* h.keep({ _tag: "Triaged", doneWhen: [...lines] }, event, { _tag: "PlanApproved" });
        seesFirstOnly(briefIn(yield* h.next()), "builder");
        yield* h.built(round(w, { [POSTS]: WRONG }));
        const fix = yield* h.next();
        expect(fix?.step).toBe("Fix");
        seesFirstOnly(briefIn(fix), "fixer");
        expect((yield* h.fixed(round(w, { [POSTS]: POSTED }))).lane._tag).toBe("Check");
        mergeElsewhere(w, { [B]: OTHER });

        const second = yield* h.next();
        expect((yield* h.read()).lane).toMatchObject({ _tag: "Build", task: 1 });
        expect(briefIn(second)).toContain(NAMES[1]);
        const empty = yield* h.built(copy(w));
        expect(empty.refused).toContain(B);
        expect(empty.lane).toMatchObject({ _tag: "Build", task: 1 });
        const done = yield* h.built(round(w, { [PIN]: PINNED, [BESIDE]: B_TEXT }));
        expect(done.lane).toMatchObject({ _tag: "Check", task: 1 });
        yield* h.next();
        expect(passes(yield* h.read())).toBe(2);
      }),
    );
  });
});
