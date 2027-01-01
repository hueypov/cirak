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
import { type Kept, Store, StoreError, testLayer } from "./store.ts";
import { next, type Target } from "./work.ts";

// A redo of the tests for a review's findings, when a test file on the lane has a non-ASCII name or was moved (issue #217).
// Git is real, in temporary folders. The writer, GitHub and the test runner are stand-ins.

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
const commit = (cwd: string): string => {
  sh(cwd, "add", "-A");
  sh(cwd, "commit", "-q", "-m", "work");
  return sh(cwd, "rev-parse", "HEAD");
};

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
  "process.exit(1);",
  "",
].join("\n");

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const PR = 7;
const BRANCH = `cirak-${ISSUE}`;

/** An origin with main, the project folder on main, and the fake runner outside both. */
const world = (extra: Record<string, string> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-redo-names-"));
  made.push(dir);
  const origin = join(dir, "origin.git");
  const root = join(dir, "work");
  const runner = join(dir, "fake-vitest.mjs");
  writeFileSync(runner, FAKE_VITEST);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  // The repo's own settings, so this machine's cannot hide the fault.
  for (const [key, value] of [
    ["user.email", "t@t"],
    ["user.name", "t"],
    ["commit.gpgsign", "false"],
    ["core.autocrlf", "false"],
    ["core.quotePath", "true"],
    ["diff.renames", "true"],
  ] as const)
    sh(root, "config", key, value);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "posts.ts"), "export const post = () => 1;\n");
  for (const [path, text] of Object.entries(extra)) writeFileSync(join(root, path), text);
  const main = commit(root);
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  return { root, origin, runner, main };
};
type World = ReturnType<typeof world>;

/** Puts `sha` on the published lane branch and the lane ref. */
const publishAt = (w: World, sha: string) => {
  sh(w.root, "push", "-q", "origin", `${sha}:refs/heads/${BRANCH}`);
  sh(w.root, "update-ref", `refs/cirak/lane/${ISSUE}`, sha);
};

/** A commit on top of `parent` with what `change` does to the folder, then main checked out again. */
const commitOn = (w: World, parent: string, change: () => void): string => {
  sh(w.root, "checkout", "-q", "--detach", parent);
  change();
  const sha = commit(w.root);
  sh(w.root, "checkout", "-q", "main");
  return sha;
};

const targetOf = (w: World): Target => ({
  repo,
  issue: ISSUE,
  root: w.root,
  config: {
    rounds: 3,
    prefix: "",
    ship: { ask: false },
    tests: { run: ["node", w.runner, "{out}"], includes: ["**/*.test.ts"] },
    mutation: { on: false },
    checks: [{ name: "ok", run: ["true"] }],
    install: [],
    within: 60,
    agents: { tests: { model: "claude:test", backup: "claude:test", effort: null, budget: null } },
  } as unknown as Config,
});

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
    pr: () => Effect.succeed({ url: "https://github.com/acme/web/pull/7", head: "", branch: BRANCH, state: "open" as const, merged: null }),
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

type Run = {
  readonly forms: ReadonlyArray<unknown>;
  /** The process stops when it would save an event of this tag. */
  readonly stopAt?: Event["_tag"];
  /** Looks at the world once the run ended. */
  readonly then?: (kept: Kept) => void;
};

/** Keeps `events`, then does each run on the same lane. Answers every prompt, and what was kept at the end. */
const runAll = (t: Target, events: ReadonlyArray<Event>, runs: ReadonlyArray<Run>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const rules = rulesOf(t.config);
      const store = yield* Store;
      let kept: Kept = yield* store.read(repo, ISSUE, rules);
      for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e, rules);
      const prompts: Array<string> = [];
      for (const { forms, stopAt, then } of runs) {
        const used =
          stopAt === undefined
            ? store
            : ({
                ...store,
                append: (r: Repo, i: number, k: Kept, e: Event, ru: Parameters<typeof store.append>[4]) =>
                  e._tag === stopAt ? Effect.fail(new StoreError({ why: "the process stopped here" })) : store.append(r, i, k, e, ru),
              } as typeof store);
        yield* Effect.exit(
          next(t).pipe(Effect.provideService(Lean, writer(forms, prompts)), Effect.provideService(Store, used)) as Effect.Effect<unknown, unknown, never>,
        );
        kept = yield* store.read(repo, ISSUE, rules);
        then?.(kept);
      }
      return { prompts, kept };
    }).pipe(Effect.provideService(Forge, forge()), Effect.provide(layer())) as Effect.Effect<{ prompts: Array<string>; kept: Kept }, unknown, never>,
  );

const p1 = { id: "p1", when: "a post is made", result: "it is posted once", why: "else it posts twice", behavior: "new" as const, code: [] };

/** A published lane whose tests for one finding are written again. The redo starts from `first` and names only `src/a.test.ts`. */
const findingsRedo = (main: string, first: string): ReadonlyArray<Event> => [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once", properties: [p1] } as Event,
  { _tag: "PlanApproved" },
  { _tag: "TestsWritten", sha: main, files: ["src/x.test.ts"], checked: [{ property: "p1", result: "red" }] },
  { _tag: "Built", pr: PR } as Event,
  { _tag: "ChecksPassed", sha: main },
  { _tag: "ReviewFailed", sha: main, findings: ["[bug] it posts twice — the guard is missing"] } as Event,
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

describe("a redo of the tests for a review's findings", { timeout: 60_000 }, () => {
  it("p2: after a stop between the push and the save, takes the writer's new version of its draft with a non-ASCII name", async () => {
    const FILE = "src/é.test.ts";
    const MARK = "the repaired version";
    const w = world();
    const first = commitOn(w, w.main, () => writeFileSync(join(w.root, "src/a.test.ts"), OLD("first findings test")));
    publishAt(w, first);
    const events = findingsRedo(w.main, first);
    const { kept } = await runAll(targetOf(w), events, [
      {
        forms: [draft(FILE, body("@crash"))],
        stopAt: "TestsBroke",
        // The story: the draft is on origin, and the step is not saved.
        then: (at) => {
          expect(at.lane._tag).toBe("TestFindings");
          expect(at.events).toHaveLength(events.length);
          expect(sh(w.origin, "ls-tree", "-r", "-z", "--name-only", `refs/heads/${BRANCH}`).split("\0")).toContain(FILE);
        },
      },
      { forms: [draft(FILE, body(MARK)), draft(FILE, body(MARK))] },
    ]);
    const written = kept.events.slice(events.length).find((e): e is Extract<Event, { _tag: "TestsWritten" }> => e._tag === "TestsWritten");
    expect(written).toBeDefined();
    expect(written!.files).toContain(FILE);
    expect(sh(w.root, "show", `${written!.sha}:${FILE}`)).toContain(MARK);
  });

  it("p4: names a test file moved on the lane since the redo by its new name and not its old one", async () => {
    const FROM = "src/before.test.ts";
    const TO = "src/after.test.ts";
    const w = world({ [FROM]: OLD("a test that moves") });
    const first = commitOn(w, w.main, () => writeFileSync(join(w.root, "src/a.test.ts"), OLD("first findings test")));
    const second = commitOn(w, first, () => sh(w.root, "mv", FROM, TO));
    publishAt(w, second);
    const { prompts } = await runAll(targetOf(w), findingsRedo(w.main, first), [{ forms: [] }]);
    expect(prompts.length).toBeGreaterThanOrEqual(1);
    expect(prompts[0]).toContain(TO);
    expect(prompts[0]).not.toContain(FROM);
  });
});
