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

/** A stand-in for vitest's JSON reporter: each `src/*.test.ts` has its named tests fail an assertion (red). */
const FAKE_VITEST = `
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const out = process.argv[2];
const dir = join(process.cwd(), "src");
const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".test.ts")) : [];
const testResults = files.map((f) => {
  const name = join(dir, f);
  const text = readFileSync(name, "utf8");
  const titles = [...text.matchAll(/it\\("([^"]+)"/g)].map((m) => m[1]);
  return { name, status: "failed", message: "", assertionResults: titles.map((title) => ({ ancestorTitles: [], title, fullName: title, status: "failed", failureMessages: ["AssertionError: expected 1 to be 2"] })) };
});
writeFileSync(out, JSON.stringify({ testResults }));
console.log("JSON report written to " + out);
process.exit(1);
`;

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const PR = 7;

const world = () => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-findings-"));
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
  const main = sh(work, "rev-parse", "HEAD");
  sh(work, "push", "-q", "origin", `${main}:refs/heads/cirak-${ISSUE}`);
  sh(work, "update-ref", `refs/cirak/lane/${ISSUE}`, main);
  return { root: work, runner, main };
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

const writer = (forms: ReadonlyArray<unknown>) => {
  const left = [...forms];
  return Lean.of({
    run: (_ask: LeanAsk) => {
      const form = left.shift();
      return form === undefined
        ? Effect.fail(new LeanError({ kind: "failed", why: "this fake writer has no more forms", usd: null, usage: null }))
        : Effect.succeed({ session: "s1", form, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 });
    },
  });
};

const layer = () => Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));

const p1 = { id: "p1", when: "a post is made", result: "it is posted once", why: "else it posts twice", behavior: "new" as const, code: [] };

const draft = (path: string, text: string) => ({
  files: [{ path, text }],
  answers: [{ property: "p1", kind: "test", file: path, name: "p1 posts once", why: null }],
  plants: [],
  gaps: [],
});

describe("the findings writer's first tests name only the files it wrote", () => {
  it("with no earlier redo, TestsWritten for the findings lists just the writer's file", async () => {
    const w = world();
    const t: Target = { repo, issue: ISSUE, root: w.root, config: configOf(w.runner) };
    const events: ReadonlyArray<Event> = [
      { _tag: "Triaged", doneWhen: ["posts once"] },
      { _tag: "Planned", plan: "Post once", properties: [p1] } as Event,
      { _tag: "PlanApproved" },
      { _tag: "TestsWritten", sha: w.main, files: ["src/x.test.ts"], checked: [{ property: "p1", result: "red" }] },
      { _tag: "Built", pr: PR } as Event,
      { _tag: "ChecksPassed", sha: w.main },
      { _tag: "ReviewFailed", sha: w.main, findings: ["[bug] it posts twice — the guard is missing"] } as Event,
    ];
    const kept = await Effect.runPromise(
      Effect.gen(function* () {
        const rules = rulesOf(t.config);
        const store = yield* Store;
        let k: Kept = yield* store.read(repo, ISSUE, rules);
        for (const e of events) k = yield* store.append(repo, ISSUE, k, e, rules);
        const atStart = k.lane._tag;
        yield* Effect.exit(
          next(t).pipe(Effect.provideService(Lean, writer([draft("src/b.test.ts", `import { expect, it } from "vitest";\nit("p1 posts once", () => {\n  expect(1).toBe(2);\n});\n`)]))) as Effect.Effect<unknown, unknown, never>,
        );
        return { atStart, after: yield* store.read(repo, ISSUE, rules) };
      }).pipe(Effect.provideService(Forge, forge()), Effect.provide(layer())) as Effect.Effect<{ atStart: string; after: Kept }, unknown, never>,
    );
    expect(kept.atStart).toBe("TestFindings");
    const written = kept.after.events.filter((e) => e._tag === "TestsWritten");
    expect(written.length).toBe(2);
    const last = written[written.length - 1]!;
    if (last._tag !== "TestsWritten") return;
    expect([...last.files]).toEqual(["src/b.test.ts"]);
  });
});
