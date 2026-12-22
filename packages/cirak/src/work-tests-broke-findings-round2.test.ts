import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event, Lane } from "./lane.ts";
import { Lean, type LeanAsk, LeanError } from "./lean.ts";
import { type Kept, Store, StoreError, testLayer } from "./store.ts";
import { commentOf, next, type Target } from "./work.ts";

// Review round 2 of #64's build: a writer's broken test goes back with the real error on every path,
// and a retry never hides a crash or bars the writer from its own draft.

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

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (cwd: string, message: string) => {
  sh(cwd, "add", "-A");
  sh(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", message);
};

// The runner's diagnostics. Only the fake runner holds them: never a prompt, a ticket or a test file.
const DIAG = "Cannot access 'posted' before initialization";
const SYN = "SyntaxError: Unexpected end of input";

/**
 * A stand-in for vitest's JSON reporter. Each `src/*.test.ts`: `@crash` fails to load with a TDZ error in the report's
 * file message; `@silent` fails to load with no message in the report, and its syntax error is printed last on the
 * terminal; else its named tests fail an assertion.
 */
const FAKE_VITEST = [
  'import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";',
  'import { join } from "node:path";',
  "const out = process.argv[2];",
  'const dir = join(process.cwd(), "src");',
  'const q = String.fromCharCode(39);',
  'const tdz = "ReferenceError: Cannot access " + q + "posted" + q + " before initialization";',
  'const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".test.ts")) : [];',
  "const silent = [];",
  "const testResults = files.map((f) => {",
  "  const name = join(dir, f);",
  '  const text = readFileSync(name, "utf8");',
  '  if (text.includes("@crash")) return { name, status: "failed", message: tdz + " at src/" + f + ":3:10", assertionResults: [] };',
  '  if (text.includes("@silent")) { silent.push(f); return { name, status: "failed", message: "", assertionResults: [] }; }',
  '  const titles = [...text.matchAll(/it[(]"([^"]+)"/g)].map((m) => m[1]);',
  '  return { name, status: "failed", message: "", assertionResults: titles.map((title) => ({ ancestorTitles: [], title, fullName: title, status: "failed", failureMessages: ["AssertionError: expected 1 to be 2"] })) };',
  "});",
  "writeFileSync(out, JSON.stringify({ testResults }));",
  'console.log("JSON report written to " + out);',
  'for (const f of silent) console.log("SyntaxError: Unexpected end of input at src/" + f + ":4:2");',
  "process.exit(1);",
  "",
].join("\n");

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const PR = 7;
const BRANCH = `cirak-${ISSUE}`;

/** An origin with main, the project folder on main, and the fake runner outside both. */
const world = (extra: Record<string, string> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-broke2-"));
  made.push(dir);
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  const runner = join(dir, "fake-vitest.mjs");
  writeFileSync(runner, FAKE_VITEST);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  mkdirSync(join(work, "src"));
  writeFileSync(join(work, "src", "posts.ts"), "export const post = () => 1;\n");
  for (const [path, text] of Object.entries(extra)) writeFileSync(join(work, path), text);
  commit(work, "main");
  sh(work, "remote", "add", "origin", origin);
  sh(work, "push", "-q", "origin", "main");
  return { root: work, dir, origin, runner, main: sh(work, "rev-parse", "HEAD") };
};

/** Puts `sha` on the published lane branch and the lane ref. */
const publishAt = (w: ReturnType<typeof world>, sha: string) => {
  sh(w.root, "push", "-q", "origin", `${sha}:refs/heads/${BRANCH}`);
  sh(w.root, "update-ref", `refs/cirak/lane/${ISSUE}`, sha);
};

/** A commit on top of main with `files`, then main checked out again. */
const sideCommit = (w: ReturnType<typeof world>, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) writeFileSync(join(w.root, path), text);
  commit(w.root, "side");
  const sha = sh(w.root, "rev-parse", "HEAD");
  sh(w.root, "reset", "-q", "--hard", w.main);
  return sha;
};

const configOf = (runner: string) =>
  ({
    rounds: 3,
    prefix: "",
    ship: { ask: false },
    tests: { run: ["node", runner, "{out}"], includes: ["**/*.test.ts"] },
    mutation: { on: false },
    checks: [{ name: "ok", run: ["true"] }],
    install: [],
    within: 60,
    agents: { tests: { model: "claude:test", backup: "claude:test", effort: null, budget: null } },
  }) as unknown as Config;

const forge = () => {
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
    pr: () => Effect.succeed({ url: "https://github.com/acme/web/pull/7", head: "", branch: "cirak-58", state: "open" as const, merged: null }),
    login: no,
    reviews: no,
    checkRuns: no,
    merge: no,
  } as unknown as Forge["Service"]);
};

/** A writer that answers each run with the next form, and fails once it has none. Every prompt is kept. */
const writer = (forms: ReadonlyArray<unknown>, prompts: Array<string>) => {
  const left = [...forms];
  return Lean.of({
    run: (ask: LeanAsk) => {
      prompts.push(ask.prompt);
      const form = left.shift();
      return form === undefined
        ? Effect.fail(new LeanError({ kind: "failed", why: "this fake writer has no more forms", usd: null, usage: null }))
        : Effect.succeed({ session: "s1", form, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 });
    },
  });
};

const layer = () => Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));

type Helpers = {
  readonly keep: (events: ReadonlyArray<Event>) => Effect.Effect<void, unknown, never>;
  /** Runs the lane; with `stopAt`, the process stops when it would record an event of that tag. */
  readonly runWith: (forms: ReadonlyArray<unknown>, stopAt?: Event["_tag"]) => Effect.Effect<Array<string>, unknown, never>;
  readonly read: () => Effect.Effect<Kept, unknown, never>;
};

const withStore = <A>(t: Target, use: (h: Helpers) => Effect.Effect<A, unknown, Store | Forge>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const rules = rulesOf(t.config);
      const store = yield* Store;
      const forgeService = yield* Forge;
      const h: Helpers = {
        keep: (events) =>
          Effect.gen(function* () {
            let kept: Kept = yield* store.read(repo, ISSUE, rules);
            for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e, rules);
          }) as Effect.Effect<void, unknown, never>,
        runWith: (forms, stopAt) =>
          Effect.gen(function* () {
            const prompts: Array<string> = [];
            const used =
              stopAt === undefined
                ? store
                : ({
                    ...store,
                    append: (r: Repo, i: number, k: Kept, e: Event, ru: Parameters<typeof store.append>[4]) =>
                      e._tag === stopAt ? Effect.fail(new StoreError({ why: "the process stopped here" })) : store.append(r, i, k, e, ru),
                  } as typeof store);
            yield* Effect.exit(
              next(t).pipe(
                Effect.provideService(Lean, writer(forms, prompts)),
                Effect.provideService(Store, used),
                Effect.provideService(Forge, forgeService),
              ) as Effect.Effect<unknown, unknown, never>,
            );
            return prompts;
          }),
        read: () => store.read(repo, ISSUE, rules) as Effect.Effect<Kept, unknown, never>,
      };
      return yield* use(h);
    }).pipe(Effect.provideService(Forge, forge()), Effect.provide(layer())) as Effect.Effect<A, unknown, never>,
  );

const p1 = { id: "p1", when: "a post is made", result: "it is posted once", why: "else it posts twice", behavior: "new" as const, code: [] };

const toTests: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once", properties: [p1] } as Event,
  { _tag: "PlanApproved" },
];

/** Events that bring a published lane to writing tests for one review finding (property p1). */
const toFindings = (main: string): ReadonlyArray<Event> => [
  ...toTests,
  { _tag: "TestsWritten", sha: main, files: ["src/x.test.ts"], checked: [{ property: "p1", result: "red" }] },
  { _tag: "Built", pr: PR } as Event,
  { _tag: "ChecksPassed", sha: main },
  { _tag: "ReviewFailed", sha: main, findings: ["[bug] it posts twice — the guard is missing"] } as Event,
];

const draft = (path: string, text: string) => ({
  files: [{ path, text }],
  answers: [{ property: "p1", kind: "test", file: path, name: "p1 posts once", why: null }],
  plants: [],
  gaps: [],
});

const body = (mark: string, extra = "") =>
  `// ${mark}\nimport { expect, it } from "vitest";\nit("p1 posts once", () => {\n  expect(posted).toBe(1);\n});\nconst posted = 1;\n${extra}`;

const OLD_A = (mark: string) => `// ${mark}\nimport { expect, it } from "vitest";\nit("p1 old", () => {\n  expect(1).toBe(2);\n});\n`;

describe("review round 2: a writer's broken test goes back with its real error, and a retry stays honest", () => {
  it("p1: a first crash on a published lane reaches the writer with the runner's error even when the draft cannot be pushed", async () => {
    const w = world();
    const t: Target = { repo, issue: ISSUE, root: w.root, config: configOf(w.runner) };
    publishAt(w, w.main);
    // From here the PR branch rejects every push.
    const hook = join(w.origin, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho rejected >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const prompts = await withStore(t, (h) =>
      Effect.gen(function* () {
        yield* h.keep(toFindings(w.main));
        return yield* h.runWith([draft("src/x.test.ts", body("@crash")), draft("src/x.test.ts", body("@asserts"))]);
      }),
    );
    expect(prompts[0]).not.toContain(DIAG);
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    expect(prompts[1]).toContain(DIAG);
  });

  it("p2: a load failure with no report message goes back with its terminal error, not another file's assertion red", async () => {
    const w = world({ "src/y.test.ts": `import { expect, it } from "vitest";\nit("y works", () => {\n  expect(1).toBe(2);\n});\n` });
    const t: Target = { repo, issue: ISSUE, root: w.root, config: configOf(w.runner) };
    const { prompts, lane } = await withStore(t, (h) =>
      Effect.gen(function* () {
        yield* h.keep(toTests);
        const prompts = yield* h.runWith([draft("src/x.test.ts", body("@silent")), draft("src/x.test.ts", body("@silent", "// two\n"))]);
        return { prompts, lane: (yield* h.read()).lane as Lane };
      }),
    );
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    expect(prompts[0]).not.toContain(SYN);
    expect(prompts[1]).toContain(SYN);
    expect(lane._tag).toBe("Parked");
    if (lane._tag !== "Parked") return;
    expect(lane.reason).toContain(SYN);
  });

  it("p3: a restart between pushing a broken findings draft and recording it still lets the writer repair that draft, and keeps every file", async () => {
    const w = world();
    const t: Target = { repo, issue: ISSUE, root: w.root, config: configOf(w.runner) };
    const first = sideCommit(w, { "src/a.test.ts": OLD_A("first findings test") });
    publishAt(w, first);
    const toRedo: ReadonlyArray<Event> = [
      ...toFindings(w.main),
      { _tag: "TestsWritten", sha: first, files: ["src/a.test.ts"], checked: [{ property: "p1", result: "green" }], found: [{ property: "p1", for: "already_passes" }] } as Event,
      { _tag: "TestsRedo", note: "make the test see the second post" } as Event,
    ];
    const { kept, atRestart } = await withStore(t, (h) =>
      Effect.gen(function* () {
        yield* h.keep(toRedo);
        // The broken retry adds b.test.ts; the process stops before TestsBroke is recorded.
        yield* h.runWith([draft("src/b.test.ts", body("@crash"))], "TestsBroke");
        const atRestart = (yield* h.read()).lane._tag;
        yield* h.runWith([draft("src/b.test.ts", body("@asserts")), draft("src/b.test.ts", body("@asserts"))]);
        return { kept: yield* h.read(), atRestart };
      }),
    );
    expect(atRestart).toBe("TestFindings");
    const written = kept.events.slice(toRedo.length).filter((e): e is Extract<Event, { _tag: "TestsWritten" }> => e._tag === "TestsWritten");
    expect(written.length).toBeGreaterThanOrEqual(1);
    const files = written[written.length - 1]!.files;
    expect(files).toContain("src/a.test.ts");
    expect(files).toContain("src/b.test.ts");
  });

  it("p4: a findings retry that leaves the earlier crashing file in the tree does not advance to the fix", async () => {
    const w = world();
    const t: Target = { repo, issue: ISSUE, root: w.root, config: configOf(w.runner) };
    publishAt(w, w.main);
    const kept = await withStore(t, (h) =>
      Effect.gen(function* () {
        yield* h.keep(toFindings(w.main));
        yield* h.runWith([draft("src/a.test.ts", body("@crash")), draft("src/b.test.ts", body("@asserts"))]);
        return yield* h.read();
      }),
    );
    const after = kept.events.slice(toFindings(w.main).length);
    const broke = after.findIndex((e) => e._tag === "TestsBroke");
    expect(broke).toBeGreaterThanOrEqual(0);
    const advanced = after.slice(broke + 1).filter((e) => e._tag === "TestsWritten" && !("found" in e && e.found));
    expect(advanced).toEqual([]);
    expect(kept.lane._tag).not.toBe("Fix");
  });

  it("p5: after an owner redo comes back broken on the tests-first path, the next prompt still shows the earlier redo file's text", async () => {
    const w = world();
    const t: Target = { repo, issue: ISSUE, root: w.root, config: configOf(w.runner) };
    const MARK = "the owner-redo draft, kept for the writer";
    const aSha = sideCommit(w, { "src/a.test.ts": OLD_A(MARK) });
    const toRedo: ReadonlyArray<Event> = [
      ...toTests,
      { _tag: "TestsWritten", sha: aSha, files: ["src/a.test.ts"], checked: [{ property: "p1", result: "green" }], found: [{ property: "p1", for: "already_passes" }] } as Event,
      { _tag: "TestsRedo", note: "make the test see the second post" } as Event,
    ];
    const prompts = await withStore(t, (h) =>
      Effect.gen(function* () {
        yield* h.keep(toRedo);
        return yield* h.runWith([draft("src/b.test.ts", body("@crash")), draft("src/b.test.ts", body("@asserts"))]);
      }),
    );
    expect(prompts[0]).toContain(MARK);
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    expect(prompts[1]).toContain(DIAG);
    expect(prompts[1]).toContain("src/a.test.ts");
    expect(prompts[1]).toContain(MARK);
  });
});

describe("review round 2: the comment when the writer's try is used up", () => {
  it("p6: the exhausted-failure comment says the lane parked and that resume gives the writer one more try", () => {
    const event = { _tag: "TestsBroke", sha: "a".repeat(40), files: ["src/x.test.ts"], output: `ReferenceError: ${DIAG}` } as Event;
    const lane = {
      _tag: "Parked",
      from: { _tag: "Tests", tries: 2 },
      reason: `the writer's tests failed to run 2 times: ReferenceError: ${DIAG}. Resume for one more try.`,
    } as unknown as Lane;
    const text = commentOf(event, lane);
    expect(text).toMatch(/parked/i);
    expect(text).toMatch(/one more (try|attempt)/i);
    expect(text).toMatch(/resume/i);
  });
});

// Review round 3 of #64 (Opus): the tests-first retry carries earlier redo files into its commit, so they must load and
// be listed for the builder's change guard, as on the findings path.
describe("review round 3: carried redo files on the tests-first path", () => {
  it("p7: a carried file that still fails to load does not advance to the build", async () => {
    const w = world();
    const t: Target = { repo, issue: ISSUE, root: w.root, config: configOf(w.runner) };
    const kept = await withStore(t, (h) =>
      Effect.gen(function* () {
        yield* h.keep(toTests);
        yield* h.runWith([draft("src/x.test.ts", body("@crash")), draft("src/y.test.ts", body("@asserts"))]);
        return yield* h.read();
      }),
    );
    const events = kept.events.map((e) => e._tag);
    expect(events.filter((e) => e === "TestsBroke").length).toBe(2);
    expect(events).not.toContain("TestsWritten");
    expect(kept.lane._tag).toBe("Parked");
  });

  it("p8: a carried redo file that loads is listed in TestsWritten's files with the new draft", async () => {
    const w = world();
    const t: Target = { repo, issue: ISSUE, root: w.root, config: configOf(w.runner) };
    const aSha = sideCommit(w, { "src/a.test.ts": OLD_A("kept from the owner's redo") });
    const toRedo: ReadonlyArray<Event> = [
      ...toTests,
      { _tag: "TestsWritten", sha: aSha, files: ["src/a.test.ts"], checked: [{ property: "p1", result: "green" }], found: [{ property: "p1", for: "already_passes" }] } as Event,
      { _tag: "TestsRedo", note: "make the test see the second post" } as Event,
    ];
    const kept = await withStore(t, (h) =>
      Effect.gen(function* () {
        yield* h.keep(toRedo);
        yield* h.runWith([draft("src/b.test.ts", body("@asserts"))]);
        return yield* h.read();
      }),
    );
    const written = kept.events.filter((e) => e._tag === "TestsWritten").at(-1) as Extract<Event, { _tag: "TestsWritten" }>;
    expect([...written.files].sort()).toEqual(["src/a.test.ts", "src/b.test.ts"]);
  });
});
