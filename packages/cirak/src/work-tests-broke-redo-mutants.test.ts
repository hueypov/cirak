import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean, type LeanAsk, LeanError } from "./lean.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { next, type Target } from "./work.ts";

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

const DIAG = "Cannot access 'posted' before initialization";
const ASSERT = "AssertionError: expected 1 to be 2";

/** A stand-in for vitest's JSON reporter: `@crash` fails to load with a TDZ message; else its named tests fail an assertion. */
const FAKE_VITEST = [
  'import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";',
  'import { join } from "node:path";',
  "const out = process.argv[2];",
  'const dir = join(process.cwd(), "src");',
  "const q = String.fromCharCode(39);",
  'const tdz = "ReferenceError: Cannot access " + q + "posted" + q + " before initialization";',
  'const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".test.ts")) : [];',
  "const testResults = files.map((f) => {",
  "  const name = join(dir, f);",
  '  const text = readFileSync(name, "utf8");',
  '  if (text.includes("@crash")) return { name, status: "failed", message: tdz + " at src/" + f + ":3:10", assertionResults: [] };',
  '  const titles = [...text.matchAll(/it[(]"([^"]+)"/g)].map((m) => m[1]);',
  '  return { name, status: "failed", message: "", assertionResults: titles.map((title) => ({ ancestorTitles: [], title, fullName: title, status: "failed", failureMessages: ["AssertionError: expected 1 to be 2"] })) };',
  "});",
  "writeFileSync(out, JSON.stringify({ testResults }));",
  'console.log("JSON report written to " + out);',
  "process.exit(1);",
  "",
].join("\n");

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const PR = 7;
const BRANCH = `cirak-${ISSUE}`;

const world = (extra: Record<string, string> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-broke-mut-"));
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

const publishAt = (w: ReturnType<typeof world>, sha: string) => {
  sh(w.root, "push", "-q", "origin", `${sha}:refs/heads/${BRANCH}`);
  sh(w.root, "update-ref", `refs/cirak/lane/${ISSUE}`, sha);
};

/** A commit on top of `parent` with `files`, then main checked out again. */
const commitOn = (w: ReturnType<typeof world>, parent: string, files: Record<string, string>) => {
  sh(w.root, "checkout", "-q", parent);
  for (const [path, text] of Object.entries(files)) writeFileSync(join(w.root, path), text);
  commit(w.root, "side");
  const sha = sh(w.root, "rev-parse", "HEAD");
  sh(w.root, "checkout", "-q", "main");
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
    pr: no,
    login: no,
    reviews: no,
    checkRuns: no,
    merge: no,
  } as unknown as Forge["Service"]);
};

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

/** Keeps `events`, runs the lane once with `forms`, and answers the prompts and what was kept. */
const run = (t: Target, events: ReadonlyArray<Event>, forms: ReadonlyArray<unknown>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const rules = rulesOf(t.config);
      const store = yield* Store;
      let kept: Kept = yield* store.read(repo, ISSUE, rules);
      for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e, rules);
      const prompts: Array<string> = [];
      yield* Effect.exit(next(t).pipe(Effect.provideService(Lean, writer(forms, prompts))) as Effect.Effect<unknown, unknown, never>);
      return { prompts, kept: yield* store.read(repo, ISSUE, rules) };
    }).pipe(Effect.provideService(Forge, forge()), Effect.provide(layer())) as Effect.Effect<{ prompts: Array<string>; kept: Kept }, unknown, never>,
  );

const p1 = { id: "p1", when: "a post is made", result: "it is posted once", why: "else it posts twice", behavior: "new" as const, code: [] };

const toTests: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once", properties: [p1] } as Event,
  { _tag: "PlanApproved" },
];

const toFindings = (main: string): ReadonlyArray<Event> => [
  ...toTests,
  { _tag: "TestsWritten", sha: main, files: ["src/x.test.ts"], checked: [{ property: "p1", result: "red" }] },
  { _tag: "Built", pr: PR } as Event,
  { _tag: "ChecksPassed", sha: main },
  { _tag: "ReviewFailed", sha: main, findings: ["[bug] it posts twice — the guard is missing"] } as Event,
];

const findingsRedo = (main: string, first: string): ReadonlyArray<Event> => [
  ...toFindings(main),
  { _tag: "TestsWritten", sha: first, files: ["src/a.test.ts"], checked: [{ property: "p1", result: "green" }], found: [{ property: "p1", for: "already_passes" }] } as Event,
  { _tag: "TestsRedo", note: "make the test see the second post" } as Event,
];

const draft = (path: string, text: string) => ({
  files: [{ path, text }],
  answers: [{ property: "p1", kind: "test", file: path, name: "p1 posts once", why: null }],
  plants: [],
  gaps: [],
});

const body = (mark: string) =>
  `// ${mark}\nimport { expect, it } from "vitest";\nit("p1 posts once", () => {\n  expect(posted).toBe(1);\n});\nconst posted = 1;\n`;

const OLD = (mark: string) => `// ${mark}\nimport { expect, it } from "vitest";\nit("p1 old", () => {\n  expect(1).toBe(2);\n});\n`;

describe("a findings retry after an owner redo", () => {
  it("still lists the lane's other test files as taken", async () => {
    const w = world({ "src/y.test.ts": OLD("a test already on main") });
    const t: Target = { repo, issue: ISSUE, root: w.root, config: configOf(w.runner) };
    const first = commitOn(w, w.main, { "src/a.test.ts": OLD("first findings test") });
    publishAt(w, first);
    const { prompts } = await run(t, findingsRedo(w.main, first), []);
    expect(prompts.length).toBeGreaterThanOrEqual(1);
    expect(prompts[0]).toContain("src/y.test.ts");
  });

  it("shows the lane head's text of a test committed since the redo", async () => {
    const w = world();
    const t: Target = { repo, issue: ISSUE, root: w.root, config: configOf(w.runner) };
    const MARK = "the broken draft pushed after the redo";
    const first = commitOn(w, w.main, { "src/a.test.ts": OLD("first findings test") });
    const second = commitOn(w, first, { "src/b.test.ts": body(`@crash ${MARK}`) });
    publishAt(w, second);
    const { prompts } = await run(t, findingsRedo(w.main, first), []);
    expect(prompts.length).toBeGreaterThanOrEqual(1);
    expect(prompts[0]).toContain(MARK);
  });
});

describe("a broken findings draft goes back with its own error only", () => {
  it("the error text holds the drafted file's crash, not another file's assertion red", async () => {
    const w = world({ "src/y.test.ts": OLD("a red test already on main") });
    const t: Target = { repo, issue: ISSUE, root: w.root, config: configOf(w.runner) };
    publishAt(w, w.main);
    const events = toFindings(w.main);
    const { kept } = await run(t, events, [draft("src/x.test.ts", body("@crash"))]);
    const broke = kept.events.slice(events.length).find((e): e is Extract<Event, { _tag: "TestsBroke" }> => e._tag === "TestsBroke");
    expect(broke).toBeDefined();
    expect(broke!.output).toContain(DIAG);
    expect(broke!.output).not.toContain(ASSERT);
  });
});

describe("a tests-first retry after an owner redo", () => {
  it("keeps the earlier redo file in the commit when the writer hands back no file", async () => {
    const w = world();
    const t: Target = { repo, issue: ISSUE, root: w.root, config: configOf(w.runner) };
    const aSha = commitOn(w, w.main, { "src/a.test.ts": OLD("the owner-redo draft") });
    const events: ReadonlyArray<Event> = [
      ...toTests,
      { _tag: "TestsWritten", sha: aSha, files: ["src/a.test.ts"], checked: [{ property: "p1", result: "green" }], found: [{ property: "p1", for: "already_passes" }] } as Event,
      { _tag: "TestsRedo", note: "make the test see the second post" } as Event,
    ];
    const cannot = { files: [], answers: [{ property: "p1", kind: "cannot", file: null, name: null, why: "no seam reaches the post" }], plants: [], gaps: [] };
    const { kept } = await run(t, events, [cannot]);
    const after = kept.events.slice(events.length).find((e) => e._tag === "TestsWritten" || e._tag === "TestsBroke") as { sha: string } | undefined;
    expect(after).toBeDefined();
    expect(sh(w.root, "ls-tree", "-r", "--name-only", after!.sha).split("\n")).toContain("src/a.test.ts");
  });
});
