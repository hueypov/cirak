import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { load, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import { triageForm } from "./intake.ts";
import type { Event } from "./lane.ts";
import { Lean, type LeanAsk, type LeanDone, LeanError, layer as leanLayer, READ_TOOLS } from "./lean.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { next, type Target } from "./work.ts";

// Lean runs on a named account (issue #141). `claude` and `codex` are stand-in programs, first on PATH, that write down
// how they were started. Git, the settings files and the lane are real; the store is in memory and GitHub a stand-in.

const LIMIT = "You've hit your 5-hour limit";
const OPUS = "claude-opus-5-6";
const LOGINS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY"];
const FOLDERS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME"];

let dir = "";
let second = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "accounts-lean-"));
  second = join(dir, "second-login");
  mkdirSync(second);
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "config", "cirak"), { recursive: true });
  vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
  vi.stubEnv("CIRAK_HOME", join(dir, "home"));
  vi.stubEnv("PATH", `${join(dir, "bin")}:${process.env.PATH ?? ""}`);
  // The machine that runs this test may have its own.
  for (const name of [...LOGINS, ...FOLDERS]) vi.stubEnv(name, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** One start of a stand-in: its arguments, the login variables it saw, and a hash of every variable. */
type Started = {
  readonly args: ReadonlyArray<string>;
  readonly seen: Readonly<Record<string, string>>;
  readonly hashes: Readonly<Record<string, string>>;
};

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const logOf = (name: string) => join(dir, `${name}.log`);
const startsOf = (name: string): ReadonlyArray<Started> =>
  existsSync(logOf(name))
    ? readFileSync(logOf(name), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Started)
    : [];
const after = (args: ReadonlyArray<string>, flag: string) => args[args.indexOf(flag) + 1];

const standIn = (name: string, body: string) => {
  const file = join(dir, "bin", name);
  writeFileSync(
    file,
    `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const args = process.argv.slice(2);
const seen = {};
for (const name of ${JSON.stringify([...LOGINS, ...FOLDERS])}) if (process.env[name] !== undefined) seen[name] = process.env[name];
const hashes = Object.fromEntries(Object.entries(process.env).map(([k, v]) => [k, createHash("sha256").update(v).digest("hex")]));
appendFileSync(${JSON.stringify(logOf(name))}, JSON.stringify({ args, seen, hashes }) + "\\n");
${body}
`,
  );
  chmodSync(file, 0o755);
};

const FORMS = {
  answer: { answer: "yes", doneWhen: ["posts once"], rule: null, reason: null, duplicateOf: null, question: null, options: [] },
  plan: {
    size: { small: false, why: "it needs a test first" },
    plan: "Post once",
    files: [{ path: "src/posts.ts", new: false }],
    covers: [{ criterion: "c1", by: "post in src/posts.ts" }],
    properties: [{ when: "a post is made", result: "it is posted once", why: "else it posts twice", behavior: "new", code: [], tool: "test" }],
    noTestsWhy: null,
    api: null,
    exam: [],
    doneWhen: [{ id: "c1", text: "posts once" }],
    tasks: [{ title: "Post once", criteria: ["c1"], files: ["src/posts.ts"] }],
    questions: [],
    gaps: [],
    pointers: [],
    jobs: [],
  },
  answers: {
    files: [{ path: "src/x.test.ts", text: 'import { expect, it } from "vitest";\nit("p1 posts once", () => {\n  expect(1).toBe(2);\n});\n' }],
    answers: [{ property: "p1", kind: "test", file: "src/x.test.ts", name: "p1 posts once", why: null }],
    plants: [],
    gaps: [],
  },
  rows: {
    rows: [{ id: "c1", grade: "pass", where: [{ file: "src/posts.ts", first: 1, last: 1 }], says: "it posts once", limit: null }],
    findings: [],
    skipped: [],
    gaps: [],
  },
} as const;

/** A `claude` at its limit on every login but the second, where it answers a form that fits the step. */
const claudeAtItsLimit = () =>
  standIn(
    "claude",
    `const say = (o) => process.stdout.write(JSON.stringify({ usage: {}, total_cost_usd: 0, ...o }));
if (process.env.CLAUDE_CONFIG_DIR !== ${JSON.stringify(second)}) {
  say({ subtype: "success", is_error: true, session_id: "first", result: ${JSON.stringify(LIMIT)} });
  process.exitCode = 1;
} else {
  const forms = ${JSON.stringify(FORMS)};
  const asked = JSON.parse(args[args.indexOf("--json-schema") + 1]).properties;
  const key = Object.keys(forms).find((k) => k in asked);
  say({ subtype: "success", is_error: false, session_id: "second", structured_output: forms[key] });
}`,
  );

/** Programs that answer `{ ok: true }` on any login. */
const claudeThatAnswers = () =>
  standIn(
    "claude",
    'process.stdout.write(JSON.stringify({ subtype: "success", is_error: false, session_id: "s", structured_output: { ok: true } }));',
  );
const codexThatAnswers = () =>
  standIn(
    "codex",
    `readFileSync(0);
for (const event of [
  { type: "thread.started", thread_id: "t" },
  { type: "item.completed", item: { type: "agent_message", text: '{"ok":true}' } },
  { type: "turn.completed", usage: {} },
]) console.log(JSON.stringify(event));`,
  );

const okForm = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false };
const runLean = (model: string, account: LeanAsk["account"]): Promise<LeanDone> =>
  Effect.runPromise(
    Lean.pipe(
      Effect.flatMap((lean) =>
        lean.run({ cwd: dir, model, account, effort: null, budget: null, tools: READ_TOOLS, prompt: "say ok", form: okForm, resume: null }),
      ),
      Effect.provide(leanLayer),
    ),
  );

// ---------------------------------------------------------------- a lane

/** Stands in for vitest's JSON reporter: every test named in src/*.test.ts fails an assertion. */
const FAKE_VITEST = `import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = join(process.cwd(), "src");
const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".test.ts")) : [];
const testResults = files.map((f) => {
  const name = join(dir, f);
  const titles = [...readFileSync(name, "utf8").matchAll(/it[(]"([^"]+)"/g)].map((m) => m[1]);
  return { name, status: "failed", message: "", assertionResults: titles.map((title) => ({ ancestorTitles: [], title, fullName: title, status: "failed", failureMessages: ["AssertionError: expected 1 to be 2"] })) };
});
writeFileSync(process.argv[2], JSON.stringify({ testResults }));
process.exit(1);
`;

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (cwd: string, message: string) => {
  sh(cwd, "add", "-A");
  sh(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", message);
};

/** A project with its origin, whose settings are `settings`. */
const project = (name: string, settings: string) => {
  const origin = join(dir, `${name}.git`);
  const root = join(dir, name);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "posts.ts"), "export const post = () => 2;\n");
  writeFileSync(join(root, ".cirak.toml"), settings);
  commit(root, "main");
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  return root;
};

/** Every lean step runs on the default login, with the same model on `second` as its backup. */
const backupsOnSecond = () =>
  writeFileSync(
    join(dir, "config", "cirak", "config.toml"),
    `[accounts.second]\nprovider = "claude"\nconfig_dir = ${JSON.stringify(second)}\n${["triage", "plan", "tests", "review"]
      .map((step) => `[agents.${step}]\nmodel = "claude:${OPUS}"\nbackup = "second:${OPUS}"\n`)
      .join("")}`,
  );

const no = () => Effect.die("not used in this test");
const forge = Forge.of({
  canonical: no,
  defaultBranch: no,
  openPr: no,
  prFor: no,
  issue: () =>
    Effect.succeed({ number: ISSUE, title: "Post once", body: "posts once", open: true, labels: [], url: "https://github.com/acme/web/issues/58", comments: [] }),
  issues: () => Effect.succeed([]),
  comment: () => Effect.succeed({ url: "https://github.com/acme/web/issues/58#issuecomment-1" }),
  closeIssue: no,
  setLabel: () => Effect.void,
  pr: no,
  login: no,
  reviews: no,
  checkRuns: no,
  merge: no,
} as unknown as Forge["Service"]);

/** Runs `next` once after each group of events, on one fresh lane. Answers the lane as kept at the end. */
const runLane = (root: string, groups: ReadonlyArray<ReadonlyArray<Event>>, lean: Layer.Layer<Lean>): Promise<Kept> => {
  const t: Target = { repo, issue: ISSUE, root, config: load(root) };
  const rules = rulesOf(t.config);
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]), lean);
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      for (const events of groups) {
        let kept = yield* store.read(repo, ISSUE, rules);
        for (const event of events) kept = yield* store.append(repo, ISSUE, kept, event, rules);
        // After a passed review the lane goes on to GitHub, which this stand-in does not play.
        yield* Effect.exit(next(t));
      }
      return yield* store.read(repo, ISSUE, rules);
    }).pipe(Effect.provideService(Forge, forge), Effect.provide(layer)) as Effect.Effect<Kept, unknown, never>,
  );
};
const tagsOf = (kept: Kept) => kept.events.map((e) => e._tag);

describe("lean runs on a named account", () => {
  it("p9: triage, plan, tests and review each move to the second account at a usage limit, and the lane goes on", async () => {
    claudeAtItsLimit();
    backupsOnSecond();
    const runner = join(dir, "fake-vitest.mjs");
    writeFileSync(runner, FAKE_VITEST);
    const first = project(
      "first",
      `[tests]\nrun = ["node", ${JSON.stringify(runner)}, "{out}"]\nincludes = ["**/*.test.ts"]\n[mutation]\non = false\n`,
    );
    const planned = await runLane(first, [[], [{ _tag: "PlanApproved" }]], leanLayer);
    expect(tagsOf(planned)).toEqual(["Triaged", "Planned", "PlanApproved", "TestsWritten"]);

    const reviewed = project("reviewed", '[[checks.run]]\nname = "ok"\nrun = ["true"]\n');
    writeFileSync(join(reviewed, "src", "posts.ts"), "export const post = () => 1;\n");
    commit(reviewed, "the lane");
    const head = sh(reviewed, "rev-parse", "HEAD");
    sh(reviewed, "update-ref", `refs/cirak/lane/${ISSUE}`, head);
    sh(reviewed, "reset", "-q", "--hard", "HEAD~1");
    const passed = await runLane(
      reviewed,
      [
        [
          { _tag: "Triaged", doneWhen: ["posts once"] },
          { _tag: "Planned", plan: "the plan" },
          { _tag: "PlanApproved" },
          { _tag: "Built" },
          { _tag: "ChecksPassed", sha: head },
        ],
      ],
      leanLayer,
    );
    expect(tagsOf(passed)).toContain("ReviewPassed");

    const starts = startsOf("claude").map(({ args, seen }) => {
      const asked = (JSON.parse(after(args, "--json-schema")!) as { properties: object }).properties;
      return { step: Object.keys(FORMS).find((key) => key in asked), folder: seen.CLAUDE_CONFIG_DIR ?? null, model: after(args, "--model") };
    });
    expect(starts).toEqual(
      Object.keys(FORMS).flatMap((step) => [
        { step, folder: null, model: OPUS },
        { step, folder: second, model: OPUS },
      ]),
    );
  }, 60_000);

  it("p10: a run on a codex account starts codex with that account's folder and the plain model name", async () => {
    codexThatAnswers();
    const done = await runLean("second:gpt-6-sol", { provider: "codex", t3: null, configDir: second });
    expect(done.form).toEqual({ ok: true });
    const starts = startsOf("codex");
    expect(starts).toHaveLength(1);
    expect(starts[0]!.seen.CODEX_HOME).toBe(second);
    expect(after(starts[0]!.args, "-m")).toBe("gpt-6-sol");
  }, 30_000);

  it("p11: a limit while a refused form is asked again moves the full prompt to the backup in a new session", async () => {
    backupsOnSecond();
    const root = project("again", "");
    const asks: Array<LeanAsk> = [];
    const usage = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
    const limited = Effect.fail(new LeanError({ kind: "failed", why: `the run ended without a form (success): ${LIMIT}`, usd: null, usage: null }));
    const lean = Lean.of({
      run: (ask) => {
        // Only triage is played: the plan after it finds no login that works.
        if (ask.form !== triageForm) return limited;
        asks.push(ask);
        if (ask.model.startsWith("second:"))
          return Effect.succeed({ session: "on-second", form: { ...FORMS.answer, doneWhen: ["said by the second account"] }, usage, usd: 0 });
        // A "yes" with no done-when line is refused.
        return ask.resume === null ? Effect.succeed({ session: "on-first", form: { ...FORMS.answer, doneWhen: [] }, usage, usd: 0 }) : limited;
      },
    });
    const kept = await runLane(root, [[]], Layer.succeed(Lean, lean));
    expect(asks.map(({ model, resume }) => ({ model, resume }))).toEqual([
      { model: `claude:${OPUS}`, resume: null },
      { model: `claude:${OPUS}`, resume: "on-first" },
      { model: `second:${OPUS}`, resume: null },
    ]);
    expect(asks[2]!.prompt).toBe(asks[0]!.prompt);
    expect(asks[2]!.account?.configDir).toBe(second);
    expect(kept.events[0]).toMatchObject({ _tag: "Triaged", doneWhen: ["said by the second account"] });
  }, 60_000);

  it("p12: a run on a named account does not see the login variables set around it", async () => {
    claudeThatAnswers();
    codexThatAnswers();
    for (const name of LOGINS) vi.stubEnv(name, `around-${name}`);
    for (const [provider, folder] of [["claude", "CLAUDE_CONFIG_DIR"], ["codex", "CODEX_HOME"]] as const) {
      const done = await runLean("second:some-model", { provider, t3: null, configDir: second });
      expect(done.form, provider).toEqual({ ok: true });
      const starts = startsOf(provider);
      expect(starts, provider).toHaveLength(1);
      expect(LOGINS.filter((name) => name in starts[0]!.seen), provider).toEqual([]);
      expect(starts[0]!.seen[folder], provider).toBe(second);
    }
  }, 30_000);

  it("p13: a claude: or codex: run starts with the environment around it unchanged", async () => {
    claudeThatAnswers();
    codexThatAnswers();
    /** Variables the system itself sets or strips when it starts a program. */
    const system = (name: string) => name === "_" || name.startsWith("__CF") || name.startsWith("DYLD_");
    const check = async (label: string) => {
      for (const provider of ["claude", "codex"]) {
        const around = { ...process.env };
        await runLean(`${provider}:some-model`, null);
        const { hashes } = startsOf(provider).at(-1)!;
        const names = [...new Set([...Object.keys(around), ...Object.keys(hashes)])].filter((name) => !system(name));
        // Names only, so a failure never prints a secret of the machine that runs this.
        const changed = names.filter((name) => (around[name] === undefined ? undefined : hash(around[name])) !== hashes[name]);
        expect(changed, `${provider}, ${label}`).toEqual([]);
      }
    };
    await check("no login variable set");
    for (const name of [...LOGINS, ...FOLDERS]) vi.stubEnv(name, `around-${name}`);
    await check("every login variable set");
    for (const provider of ["claude", "codex"])
      expect(Object.keys(startsOf(provider).at(-1)!.seen).sort(), provider).toEqual([...LOGINS, ...FOLDERS].sort());
  }, 30_000);
});
