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
import type { Event, Lane } from "./lane.ts";
import { Lean, type LeanAsk, LeanError } from "./lean.ts";
import { publishLane, workspace } from "./local.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { fixed, next, type Target } from "./work.ts";

// Review findings on #64's build: the writer's broken tests must go back with the real runner diagnostic,
// a runtime error inside a named test is not the intended red, a broken retry keeps earlier findings tests
// guarded, and the last broken draft survives a park and git maintenance.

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

// The runner's diagnostic. Only the fake runner's report holds it: never a prompt, a ticket or a test file.
const DIAG = "Cannot access 'posted' before initialization";

/**
 * A stand-in for vitest's JSON reporter, as `.cirak.toml` runs it: it writes the report to `{out}` and prints only
 * `JSON report written to ...`. Each `src/*.test.ts`: `@crash` fails to load with a TDZ error; `@missing` fails to
 * load for want of code; `@throws` has its named tests fail with a ReferenceError; else they fail an assertion.
 */
const FAKE_VITEST = `
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const out = process.argv[2];
const dir = join(process.cwd(), "src");
const tdz = "ReferenceError: Cannot access " + String.fromCharCode(39) + "posted" + String.fromCharCode(39) + " before initialization\\n    at src/x.test.ts:3:10";
const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".test.ts")) : [];
const testResults = files.map((f) => {
  const name = join(dir, f);
  const text = readFileSync(name, "utf8");
  if (text.includes("@crash")) return { name, status: "failed", message: tdz, assertionResults: [] };
  if (text.includes("@missing")) return { name, status: "failed", message: "Failed to load url ./posts.ts (resolved id: ./posts.ts). Does the file exist?", assertionResults: [] };
  const titles = [...text.matchAll(/it\\("([^"]+)"/g)].map((m) => m[1]);
  const why = text.includes("@throws") ? tdz : "AssertionError: expected 1 to be 2";
  return { name, status: "failed", message: "", assertionResults: titles.map((title) => ({ ancestorTitles: [], title, fullName: title, status: "failed", failureMessages: [why] })) };
});
writeFileSync(out, JSON.stringify({ testResults }));
console.log("JSON report written to " + out);
process.exit(1);
`;

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const PR = 7;

/** An origin with main, the project folder on main, and the fake runner outside both. */
const world = () => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-broke-"));
  made.push(dir);
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  const runner = join(dir, "fake-vitest.mjs");
  writeFileSync(runner, FAKE_VITEST);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  mkdirSync(join(work, "src"));
  writeFileSync(join(work, "src", "posts.ts"), "export const post = () => 1;\n");
  commit(work, "main");
  sh(work, "remote", "add", "origin", origin);
  sh(work, "push", "-q", "origin", "main");
  return { root: work, dir, runner, main: sh(work, "rev-parse", "HEAD") };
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
  readonly runWith: (forms: ReadonlyArray<unknown>) => Effect.Effect<Array<string>, unknown, never>;
  readonly read: () => Effect.Effect<Kept, unknown, never>;
};

/** One store for a whole test: `use` gets helpers that keep events and run the lane with a writer. */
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
        runWith: (forms) =>
          Effect.gen(function* () {
            const prompts: Array<string> = [];
            yield* Effect.exit(
              next(t).pipe(
                Effect.provideService(Lean, writer(forms, prompts)),
                Effect.provideService(Store, store),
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

/** The writer's form: one file with one named test for p1. */
const draft = (path: string, text: string) => ({
  files: [{ path, text }],
  answers: [{ property: "p1", kind: "test", file: path, name: "p1 posts once", why: null }],
  plants: [],
  gaps: [],
});

const body = (mark: string, extra = "") =>
  `// ${mark}\nimport { expect, it } from "vitest";\nit("p1 posts once", () => {\n  expect(posted).toBe(1);\n});\nconst posted = 1;\n${extra}`;

const tags = (kept: Kept) => kept.events.map((e) => e._tag);

describe("a writer's broken test goes back with its real error, and stays safe", () => {
  it("p1: a draft whose TDZ error is only in the JSON report goes back with that error, and the park reason holds it", async () => {
    const w = world();
    const t: Target = { repo, issue: ISSUE, root: w.root, config: configOf(w.runner) };
    const { prompts, lane } = await withStore(t, (h) =>
      Effect.gen(function* () {
        yield* h.keep(toTests);
        const prompts = yield* h.runWith([draft("src/x.test.ts", body("@crash")), draft("src/x.test.ts", body("@crash", "// two\n"))]);
        return { prompts, lane: (yield* h.read()).lane as Lane };
      }),
    );
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    expect(prompts[0]).not.toContain(DIAG);
    expect(prompts[1]).toContain(DIAG);
    expect(lane._tag).toBe("Parked");
    if (lane._tag !== "Parked") return;
    expect(lane.reason).toContain(DIAG);
  });

  // Owner decision (issue #64, review round 1): a named test that ran and failed is red whatever it threw, as tea
  // (frozen/packages/pipeline/src/stages/test-writer/results.ts:7). Only a file that did not load goes back.
  it.each(["@throws", "@asserts", "@missing"])("p2: %s reads red and advances to Build", async (marker) => {
    const w = world();
    const t: Target = { repo, issue: ISSUE, root: w.root, config: configOf(w.runner) };
    const kept = await withStore(t, (h) =>
      Effect.gen(function* () {
        yield* h.keep(toTests);
        yield* h.runWith([draft("src/x.test.ts", body(marker))]);
        return yield* h.read();
      }),
    );
    expect(tags(kept)).toContain("TestsWritten");
    expect(tags(kept)).not.toContain("TestsBroke");
    expect(kept.lane._tag).toBe("Build");
  });

  it("p3: after an owner redo and a broken retry, a fix that changes the findings test kept from before the redo waits for the owner", async () => {
    const w = world();
    const t: Target = { repo, issue: ISSUE, root: w.root, config: configOf(w.runner) };
    // The findings writer's first tests, src/a.test.ts, on the published lane branch.
    writeFileSync(join(w.root, "src", "a.test.ts"), `import { expect, it } from "vitest";\nit("p1 old", () => {\n  expect(1).toBe(2);\n});\n`);
    commit(w.root, "Tests for the review's findings");
    const first = sh(w.root, "rev-parse", "HEAD");
    sh(w.root, "push", "-q", "origin", `${first}:refs/heads/cirak-${ISSUE}`);
    sh(w.root, "update-ref", `refs/cirak/lane/${ISSUE}`, first);
    sh(w.root, "reset", "-q", "--hard", w.main);

    const toRedo: ReadonlyArray<Event> = [
      ...toTests,
      { _tag: "TestsWritten", sha: w.main, files: ["src/x.test.ts"], checked: [{ property: "p1", result: "red" }] },
      { _tag: "Built", pr: PR } as Event,
      { _tag: "ChecksPassed", sha: w.main },
      { _tag: "ReviewFailed", sha: w.main, findings: ["[bug] it posts twice — the guard is missing"] } as Event,
      { _tag: "TestsWritten", sha: first, files: ["src/a.test.ts"], checked: [{ property: "p1", result: "green" }], found: [{ property: "p1", for: "already_passes" }] } as Event,
      { _tag: "TestsRedo", note: "make the test see the second post" } as Event,
    ];

    const result = await withStore(t, (h) =>
      Effect.gen(function* () {
        yield* h.keep(toRedo);
        const atRedo = (yield* h.read()).lane;
        yield* h.runWith([draft("src/b.test.ts", body("@crash")), draft("src/b.test.ts", body("@asserts"))]);
        const lane = (yield* h.read()).lane;
        if (lane._tag !== "Fix") return { atRedo: atRedo._tag, lane: lane._tag, after: null };
        // A builder's fix that changes the kept findings test, with no deviation.
        const at = join(w.dir, "fixer");
        sh(w.root, "worktree", "add", "--detach", "--quiet", at, `refs/cirak/lane/${ISSUE}`);
        writeFileSync(join(at, "src", "a.test.ts"), `import { it } from "vitest";\nit("p1 old", () => {});\n`);
        writeFileSync(join(at, "src", "posts.ts"), "export const post = () => 2;\n");
        commit(at, "the fix");
        const after = yield* fixed(t, at, { summary: "fixed the guard", deviations: [], notes: [] });
        return { atRedo: atRedo._tag, lane: lane._tag, after };
      }),
    );
    expect(result.atRedo).toBe("TestFindings");
    expect(result.lane).toBe("Fix");
    expect(result.after).toMatchObject({ _tag: "AwaitTouchedOk", files: ["src/a.test.ts"] });
  });

  it("p4: after the lane parks on a broken draft and git prunes unreachable commits, resume still shows the writer that draft", async () => {
    const w = world();
    const t: Target = { repo, issue: ISSUE, root: w.root, config: configOf(w.runner) };
    const MARK = "the second broken draft, kept for the writer";
    const { parked, resumed } = await withStore(t, (h) =>
      Effect.gen(function* () {
        yield* h.keep(toTests);
        yield* h.runWith([draft("src/x.test.ts", body("@crash")), draft("src/x.test.ts", body("@crash", `// ${MARK}\n`))]);
        const parked = (yield* h.read()).lane._tag;
        // Ordinary git maintenance once the retention has passed.
        sh(w.root, "worktree", "prune");
        sh(w.root, "reflog", "expire", "--expire=now", "--all");
        sh(w.root, "gc", "--quiet", "--prune=now");
        yield* h.keep([{ _tag: "Resumed" } as Event]);
        return { parked, resumed: yield* h.runWith([]) };
      }),
    );
    expect(parked).toBe("Parked");
    expect(resumed.length).toBeGreaterThanOrEqual(1);
    expect(resumed[0]).toContain(MARK);
  });
});

describe("a fix saved from the agent's copy once the PR is open", () => {
  it("#137 p1: `fixed`, run with the copy as its root, moves the PR's branch on the remote and the lane to the fix", async () => {
    const w = world();
    const home = { issue: ISSUE, branch: `cirak-${ISSUE}`, published: true };
    publishLane(w.root, home, w.main);
    const at = workspace(w.root, repo, ISSUE, "Fix", { _tag: "Lane", home });
    writeFileSync(join(at, "src", "posts.ts"), "export const post = () => 2;\n");
    commit(at, "the fix");
    const fix = sh(at, "rev-parse", "HEAD");
    // As the command does in the copy: the target's root is the copy.
    const t: Target = { repo, issue: ISSUE, root: at, config: configOf(w.runner) };

    const lanes = await withStore(t, (h) =>
      Effect.gen(function* () {
        yield* h.keep([
          ...toTests,
          { _tag: "TestsWritten", sha: w.main, files: ["src/x.test.ts"], checked: [{ property: "p1", result: "red" }] },
          { _tag: "Built", pr: PR } as Event,
          { _tag: "ChecksFailed", sha: w.main, output: "it posts twice" },
        ]);
        const before = (yield* h.read()).lane._tag;
        const after = yield* fixed(t, at, { summary: "fixed the guard", deviations: [], notes: [] });
        return { before, after: after._tag };
      }),
    );
    expect(lanes.before).toBe("Fix");
    expect(lanes.after).not.toBe("Fix");
    expect(sh(join(w.dir, "origin.git"), "rev-parse", `refs/heads/${home.branch}`)).toBe(fix);
    expect(sh(w.root, "rev-parse", `refs/cirak/lane/${ISSUE}`)).toBe(fix);
  });
});
