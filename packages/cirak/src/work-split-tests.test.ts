import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Exit, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event, Lane } from "./lane.ts";
import { Lean, type LeanAsk, LeanError } from "./lean.ts";
import type { Report } from "./report.ts";
import { reviewForm } from "./review.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { writerForm } from "./testwriter.ts";
import { built, fixed, type Next, next, say, type Target } from "./work.ts";

// In a split plan each task's builder gets only the tests of its own task and of the tasks before it (issue #171). Each
// test runs on a real git origin, project folder and store, with real check commands. Only GitHub and the model are
// stand-ins.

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
const FOUND = "src/found.test.ts";

/** A test file for the stand-in runner below. It does not compile until `from` exports `name`. */
const testOf = (id: string, name: string, from: string) =>
  `import { ${name} } from "./${from}";\nimport { it } from "vitest";\nit("${id} works", () => void ${name});\n`;
const A_TEXT = testOf("p1", "postOnce", "posts.ts");
// Windows line ends and no newline at the end, so a copy that is not exact shows.
const B_TEXT = `${testOf("p2", "pin", "pin.ts")}// first\r\n// last`;
const C_TEXT = testOf("p3", "tag", "tag.ts");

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
/** The repo's test command, with vitest's report: a file that misses a name does not load, and "@red" fails its tests. */
const RUNNER = `${MISSING}
const testResults = tests.map((f) => {
  const name = join(dir, f);
  if (missingIn(f).length) return { name, status: "failed", message: "The requested module does not provide an export: " + missingIn(f)[0], assertionResults: [] };
  const text = readFileSync(name, "utf8");
  const status = text.includes("@red") ? "failed" : "passed";
  const titles = [...text.matchAll(/it\\("([^"]+)"/g)].map((m) => m[1]);
  return { name, status, message: "", assertionResults: titles.map((title) => ({ ancestorTitles: [], title, fullName: title, status, failureMessages: status === "failed" ? ["AssertionError"] : [] })) };
});
writeFileSync(process.argv[2], JSON.stringify({ testResults }));
`;

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

type World = { readonly root: string; readonly dir: string };
type Edits = Readonly<Record<string, string>>;

const write = (at: string, edits: Edits) => {
  mkdirSync(join(at, "src"), { recursive: true });
  for (const [path, text] of Object.entries(edits)) writeFileSync(join(at, path), text);
};
const commit = (at: string, message: string): string => {
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", message);
  return sh(at, "rev-parse", "HEAD");
};

/** An origin with main, the project folder on main, and the two commands outside both. */
const world = (): World => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-split-"));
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

const tip = (w: World) => sh(w.root, "rev-parse", REF);
const filesOn = (w: World): ReadonlyArray<string> => sh(w.root, "ls-tree", "-r", "--name-only", REF).split("\n");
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

type Hands = {
  /** Puts events on the ledger, as earlier steps did. */
  readonly keep: (...events: ReadonlyArray<unknown>) => Effect.Effect<void, unknown>;
  readonly read: () => Effect.Effect<Kept, unknown>;
  /** Each answers the lane after it, moved or refused. */
  readonly built: (at: string, report?: Partial<Report>) => Effect.Effect<Lane, unknown>;
  readonly fixed: (at: string) => Effect.Effect<Lane, unknown>;
  readonly say: (words: Parameters<typeof say>[1]) => Effect.Effect<Lane, unknown>;
  /** What `next` answers; null when it failed. */
  readonly next: () => Effect.Effect<Next | null, unknown>;
  readonly asks: Array<LeanAsk>;
};

/** What the model answers, in order: the writer's forms and the reviewer's sheets. With none left, its run fails. */
type Model = { readonly drafts?: ReadonlyArray<unknown>; readonly sheets?: ReadonlyArray<unknown>; readonly rounds?: number };

const play = <X>(w: World, model: Model, use: (h: Hands) => Effect.Effect<X, unknown>): Promise<X> => {
  const config = configOf(w, model.rounds ?? 3);
  const t: Target = { repo, issue: ISSUE, root: w.root, config };
  const rules = rulesOf(config);
  const drafts = [...(model.drafts ?? [])];
  const sheets = [...(model.sheets ?? [])];
  const asks: Array<LeanAsk> = [];
  const lean = Lean.of({
    run: (ask: LeanAsk) => {
      asks.push(ask);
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
      const run = (what: unknown) =>
        Effect.exit(
          (what as Effect.Effect<unknown, unknown, Store | Forge | Lean>).pipe(
            Effect.provideService(Store, store),
            Effect.provideService(Forge, forge),
            Effect.provideService(Lean, lean),
          ) as Effect.Effect<unknown, unknown>,
        );
      const read = () => store.read(repo, ISSUE, rules) as Effect.Effect<Kept, unknown>;
      const then = (what: unknown) =>
        Effect.gen(function* () {
          yield* run(what);
          return (yield* read()).lane;
        });
      const full = (report: Partial<Report> = {}): Report => ({ summary: "done", deviations: [], notes: [], ...report });
      return yield* use({
        keep: (...events) =>
          Effect.gen(function* () {
            let kept = yield* read();
            for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e as Event, rules);
          }) as Effect.Effect<void, unknown>,
        read,
        built: (at, report) => then(built(t, at, full(report))),
        fixed: (at) => then(fixed(t, at, full())),
        say: (words) => then(say(t, words)),
        next: () =>
          Effect.gen(function* () {
            const exit = yield* run(next(t));
            return Exit.isSuccess(exit) ? (exit.value as Next) : null;
          }),
        asks,
      });
    }).pipe(Effect.provide(layer)) as Effect.Effect<X, unknown>,
  );
};

/** An approved plan with `n` tasks: one done-when line and one new Property for each. `old`: from before this change. */
const planned = (n: number, old = false): ReadonlyArray<unknown> => {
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
        ...(old ? {} : { task: i + 1 }),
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

const tags = (kept: Kept) => kept.events.map((e) => e._tag);

describe("the tests of a split plan", { timeout: 120_000 }, () => {
  it("p1: the first task passes its checks and goes to its review with no fix round, while the second task's test does not compile yet", async () => {
    const w = world();
    await play(w, { drafts: [two] }, (h) =>
      Effect.gen(function* () {
        yield* h.keep(...planned(2));
        expect((yield* h.next())?.step).toBe("Build");
        expect((yield* h.built(round(w, { [POSTS]: POSTED })))._tag).toBe("Check");
        yield* h.next();
        const kept = yield* h.read();
        expect(tags(kept)).toContain("ChecksPassed");
        expect(tags(kept)).not.toContain("ChecksFailed");
        expect(h.asks.some((ask) => ask.form === reviewForm)).toBe(true);
        // The reviewer has no answer here, so the lane parks at the review it reached.
        const at = kept.lane._tag === "Parked" ? kept.lane.from : kept.lane;
        expect(at).toMatchObject({ _tag: "Review", task: 0, round: 0 });
      }),
    );
  });

  it("p2: the second task's build starts with its test file exactly as written, absent until then, on top of the first task's work", async () => {
    const w = world();
    await play(w, { drafts: [two], sheets: [passing("c1")] }, (h) =>
      Effect.gen(function* () {
        yield* h.keep(...planned(2));
        yield* h.next();
        expect(filesOn(w)).not.toContain(B);
        yield* h.built(round(w, { [POSTS]: POSTED }));
        expect(filesOn(w)).not.toContain(B);
        const now = yield* h.next();
        expect(now).toMatchObject({ mover: "agent", step: "Build" });
        expect((yield* h.read()).lane).toMatchObject({ _tag: "Build", task: 1 });
        expect(textOn(w, B)).toBe(B_TEXT);
        expect(textOn(w, A)).toBe(A_TEXT);
        expect(textOn(w, POSTS)).toBe(POSTED);
      }),
    );
  });

  it("p3: the first task's build starts with the first task's test file and not the second's", async () => {
    const w = world();
    await play(w, { drafts: [two] }, (h) =>
      Effect.gen(function* () {
        yield* h.keep(...planned(2));
        expect((yield* h.next())?.step).toBe("Build");
        expect((yield* h.read()).lane).toMatchObject({ _tag: "Build", task: 0 });
        expect(textOn(w, A)).toBe(A_TEXT);
        expect(filesOn(w)).not.toContain(B);
      }),
    );
  });

  it("p4: a first task whose checks fail on its own work starts fix round 1 with the check's output", async () => {
    const w = world();
    await play(w, { drafts: [two] }, (h) =>
      Effect.gen(function* () {
        yield* h.keep(...planned(2));
        yield* h.next();
        // It changes the source, but not to what its own test needs.
        yield* h.built(round(w, { [POSTS]: "export const post = () => 5;\n" }));
        const now = yield* h.next();
        expect(now).toMatchObject({ mover: "agent", step: "Fix" });
        const { lane } = yield* h.read();
        expect(lane).toMatchObject({ _tag: "Fix", task: 0, round: 1, problem: { from: "checks" } });
        const output = lane._tag === "Fix" && lane.problem.from === "checks" ? lane.problem.output : "";
        expect(output).toContain(`${A} needs postOnce`);
      }),
    );
  });

  it("p9: after the owner takes tests that surprised, the first task's build starts without the second task's test file", async () => {
    const w = world();
    // The first test already passes on main, which is a surprise for a new Property.
    const green = testOf("p1", "post", "posts.ts");
    await play(w, { drafts: [draft([A, green], [B, B_TEXT])] }, (h) =>
      Effect.gen(function* () {
        yield* h.keep(...planned(2));
        expect((yield* h.next())?.step).toBe("AwaitTestsOk");
        yield* h.say("approve");
        expect((yield* h.next())?.step).toBe("Build");
        expect((yield* h.read()).lane).toMatchObject({ _tag: "Build", task: 0 });
        expect(textOn(w, A)).toBe(green);
        expect(filesOn(w)).not.toContain(B);
      }),
    );
  });

  it("p10: a finding's test at the path of a held test is refused, with that path named", async () => {
    const w = world();
    const finding = 'import { it } from "vitest";\n// @red\nit("p1 works", () => {});\n';
    await play(w, { drafts: [two, draft([B, finding]), draft([FOUND, finding])] }, (h) =>
      Effect.gen(function* () {
        yield* h.keep(...planned(2));
        yield* h.next();
        yield* h.built(round(w, { [POSTS]: POSTED }));
        // No reviewer answers, so the lane parks at the review. The failed review is put there by hand.
        yield* h.next();
        yield* h.keep({ _tag: "Resumed" }, { _tag: "ReviewFailed", sha: tip(w), findings: ["[bug] an empty post is taken"] });
        expect((yield* h.read()).lane._tag).toBe("TestFindings");
        // It is held: not on the lane, so nothing there says the path is taken.
        expect(filesOn(w)).not.toContain(B);
        const before = h.asks.length;
        expect((yield* h.next())?.step).toBe("Fix");
        const asked = h.asks.slice(before).filter((ask) => ask.form === writerForm);
        expect(asked).toHaveLength(2);
        expect(asked[1]!.prompt).toContain("refused");
        expect(asked[1]!.prompt).toContain(B);
        expect(filesOn(w)).toContain(FOUND);
        expect(filesOn(w)).not.toContain(B);
      }),
    );
  });

  it("p11: after a cut removes the second of three tasks, the next build has the third task's test file and not the second's", async () => {
    const w = world();
    const three = draft([A, A_TEXT], [B, B_TEXT], [C, C_TEXT]);
    await play(w, { drafts: [three], sheets: [passing("c1")], rounds: 0 }, (h) =>
      Effect.gen(function* () {
        yield* h.keep(...planned(3));
        yield* h.next();
        // With no fix rounds, the first failed check stops the lane for the owner.
        yield* h.built(round(w, { [POSTS]: "export const post = () => 5;\n" }));
        expect((yield* h.next())?.step).toBe("Parked");
        expect((yield* h.say({ cut: "Leave pinning out.", drop: ["c2"] }))._tag).toBe("Fix");
        expect(filesOn(w)).not.toContain(C);
        yield* h.fixed(round(w, { [POSTS]: POSTED }));
        expect((yield* h.next())?.step).toBe("Build");
        const { lane } = yield* h.read();
        expect(lane._tag === "Build" ? lane.brief.tasks[lane.task]?.title : null).toBe("tag");
        expect(textOn(w, C)).toBe(C_TEXT);
        expect(filesOn(w)).not.toContain(B);
      }),
    );
  });

  it("p12: the first builder's brief says that the later tasks' tests come with their own tasks", async () => {
    const w = world();
    await play(w, { drafts: [two] }, (h) =>
      Effect.gen(function* () {
        yield* h.keep(...planned(2));
        const now = yield* h.next();
        expect(now).toMatchObject({ mover: "agent", step: "Build" });
        const brief = now?.mover === "agent" ? now.brief : "";
        // The words are free: one sentence must speak of the tests of later tasks, and of their tasks.
        const sentences = brief.split(/(?<=[.!?])\s+|\n/);
        const told = sentences.filter((s) => /\btests?\b/i.test(s) && /\blater\b/i.test(s) && /\btasks?\b/i.test(s));
        expect(told).not.toEqual([]);
      }),
    );
  });

  it("p13: a later task whose builder committed nothing goes to its checks without the owner, with the builder's words as a note", async () => {
    const w = world();
    const SAYS = "Pinning was already built by the first builder.";
    await play(w, { drafts: [two], sheets: [passing("c1")] }, (h) =>
      Effect.gen(function* () {
        yield* h.keep(...planned(2));
        yield* h.next();
        yield* h.built(round(w, { [POSTS]: POSTED, [PIN]: PINNED }));
        expect((yield* h.next())?.step).toBe("Build");
        expect((yield* h.read()).lane).toMatchObject({ _tag: "Build", task: 1 });
        const lane = yield* h.built(copy(w), { summary: SAYS });
        expect(lane).toMatchObject({ _tag: "Check", task: 1 });
        expect(lane._tag === "Check" ? (lane.brief.notes ?? []).join("\n") : "").toContain(SAYS);
        yield* h.next();
        expect(tags(yield* h.read()).filter((tag) => tag === "ChecksPassed")).toHaveLength(2);
      }),
    );
  });

  it("p14: a first task whose builder committed nothing parks, and the owner may go on with the work as it is", async () => {
    const w = world();
    await play(w, { drafts: [two] }, (h) =>
      Effect.gen(function* () {
        yield* h.keep(...planned(2));
        expect((yield* h.next())?.step).toBe("Build");
        expect((yield* h.built(copy(w), { summary: "Nothing to do." }))._tag).toBe("Parked");
        const now = yield* h.next();
        expect(now).toMatchObject({ mover: "person", step: "Parked" });
        expect(now?.mover === "person" ? now.say.some((s) => s.startsWith("approve")) : false).toBe(true);
        expect(yield* h.say("approve")).toMatchObject({ _tag: "Check", task: 0 });
      }),
    );
  });

  it("p15: a lane from before this change is at the second task's build after the first task's review", async () => {
    const w = world();
    sh(w.root, "update-ref", REF, "HEAD");
    // Both tests are on the lane from the start, and no event says anything is held.
    const tests = sh(round(w, { [A]: A_TEXT, [B]: B_TEXT }), "rev-parse", "HEAD");
    sh(w.root, "update-ref", REF, tests);
    const work = sh(round(w, { [POSTS]: POSTED }), "rev-parse", "HEAD");
    sh(w.root, "update-ref", REF, work);
    await play(w, {}, (h) =>
      Effect.gen(function* () {
        yield* h.keep(
          ...planned(2, true),
          { _tag: "TestsWritten", sha: tests, files: [A, B], checked: [{ property: "p1", result: "red" }, { property: "p2", result: "red" }] },
          { _tag: "TaskBuilt" },
          { _tag: "ChecksPassed", sha: work },
          { _tag: "ReviewPassed", sha: work },
        );
        expect((yield* h.read()).lane).toMatchObject({ _tag: "Build", task: 1 });
        expect(yield* h.next()).toMatchObject({ mover: "agent", step: "Build" });
        expect(tip(w)).toBe(work);
      }),
    );
  });

  it("the whole job: both tasks are built with their own tests, no fix round, and no question to a person between them", async () => {
    const w = world();
    await play(w, { drafts: [two], sheets: [passing("c1"), passing("c2")] }, (h) =>
      Effect.gen(function* () {
        yield* h.keep(...planned(2));
        expect((yield* h.next())?.mover).toBe("agent");
        expect(filesOn(w)).not.toContain(B);
        yield* h.built(round(w, { [POSTS]: POSTED }));
        expect(yield* h.next()).toMatchObject({ mover: "agent", step: "Build" });
        yield* h.built(round(w, { [PIN]: PINNED }));
        yield* h.next();
        const all = tags(yield* h.read());
        const count = (tag: string) => all.filter((t) => t === tag).length;
        expect({ written: count("TestsWritten"), first: count("TaskBuilt"), last: count("Built"), failed: count("ChecksFailed"), fixed: count("Fixed") }).toEqual({
          written: 1,
          first: 1,
          last: 1,
          failed: 0,
          fixed: 0,
        });
        expect(count("ReviewPassed")).toBeGreaterThanOrEqual(2);
        expect(h.asks.filter((ask) => ask.form === writerForm)).toHaveLength(1);
        expect(textOn(w, A)).toBe(A_TEXT);
        expect(textOn(w, B)).toBe(B_TEXT);
      }),
    );
  });
});
