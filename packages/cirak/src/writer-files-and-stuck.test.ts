import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Exit, Layer } from "effect";
import { afterEach, expect, it } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean, type LeanAsk } from "./lean.ts";
import { Store, testLayer } from "./store.ts";
import { next, type Target } from "./work.ts";

// A writer's answer that holds both files and a `stuck` text. Each run has its own git repo with a bare origin, its own
// home and an in-memory store. The writer and GitHub are fakes.

const repo: Repo = { owner: "acme", name: "moves" };
const ISSUE = 210;
const SESSION = "writer-session";

const jobs = ["Tests", "TestFindings", "AnswerMutants", "Exam"] as const;
type Job = (typeof jobs)[number];

const property = { id: "p1", when: "a move is repeated", result: "it is made once", why: "else it is made twice", behavior: "new" as const, code: [] };
const change = { path: "AGENTS.md", change: "Say that a move is made once", why: "the approved plan" };
const survivor = { mutant: "move.ts:1:21:abcdef", mutator: "BooleanLiteral", original: "true", replacement: "false" };

/** Stands in for vitest's JSON reporter: every test in the copy's root runs and fails an assertion. */
const RUNNER = `
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.cwd();
const testResults = readdirSync(dir).filter((f) => f.endsWith(".test.ts")).map((f) => {
  const titles = [...readFileSync(join(dir, f), "utf8").matchAll(/it\\("([^"]+)"/g)].map((m) => m[1]);
  return { name: join(dir, f), status: "failed", message: "", assertionResults: titles.map((title) => ({ ancestorTitles: [], title, fullName: title, status: "failed", failureMessages: ["AssertionError: expected 2 to be 1"] })) };
});
writeFileSync(process.argv[2], JSON.stringify({ testResults }));
process.exit(1);
`;

const made: Array<string> = [];
const savedHome = process.env.CIRAK_HOME;
afterEach(() => {
  if (savedHome === undefined) delete process.env.CIRAK_HOME;
  else process.env.CIRAK_HOME = savedHome;
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const world = () => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-files-and-stuck-"));
  made.push(dir);
  const home = join(dir, "home");
  mkdirSync(home);
  process.env.CIRAK_HOME = home;
  const runner = join(dir, "runner.mjs");
  writeFileSync(runner, RUNNER);
  const root = join(dir, "project");
  const origin = join(dir, "origin.git");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "init", "-q", "-b", "main", root);
  writeFileSync(join(root, "move.ts"), "export const move = true;\n");
  writeFileSync(join(root, "AGENTS.md"), "Keep the moves simple.\n");
  git(root, "add", "-A");
  git(root, "-c", "user.name=Writer", "-c", "user.email=writer@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "initial");
  git(root, "remote", "add", "origin", origin);
  git(root, "push", "-q", "origin", "main");
  const head = git(root, "rev-parse", "HEAD").trim();
  git(root, "update-ref", `refs/cirak/lane/${ISSUE}`, head);
  return { root, runner, head };
};

/** What happened on the lane before the step under test. */
const history = (job: Job, head: string): ReadonlyArray<Event> => {
  const approved: ReadonlyArray<Event> = [
    { _tag: "Triaged", doneWhen: ["a repeated move is made once"] },
    { _tag: "Planned", plan: "Make a move once.", properties: [property], ...(job === "Exam" ? { exam: [change] as [typeof change] } : {}) },
    { _tag: "PlanApproved" },
  ];
  if (job === "Tests" || job === "Exam") return approved;
  const built: ReadonlyArray<Event> = [
    ...approved,
    { _tag: "TestsWritten", sha: head, files: ["first.test.ts"], checked: [{ property: "p1", result: "red" }] },
    { _tag: "Built" },
    { _tag: "ChecksPassed", sha: head },
  ];
  return job === "TestFindings"
    ? [...built, { _tag: "ReviewFailed", sha: head, findings: ["[bug] a repeated move is made twice"] }]
    : [...built, { _tag: "Mutated", sha: head, found: 1, ran: 1, killed: 0, compileErrors: 0, known: 0, survived: [survivor] }];
};

const FILE = "once.test.ts";
const NAME = "p1 makes a move once";
const TEXT = `import { expect, it } from "vitest";\nit("${NAME}", () => {\n  expect(2).toBe(1);\n});\n`;

/** A complete answer for the step: its files, and no stop. */
const complete = (job: Job) => {
  const files = [{ path: FILE, text: TEXT }];
  if (job === "Exam") return { stuck: null, files: [{ path: change.path, text: "A move is made once.\n" }] };
  if (job === "AnswerMutants") return { stuck: null, files, answers: [{ mutant: survivor.mutant, answer: "test", test: NAME, file: FILE, why: null }], gaps: [] };
  return { stuck: null, files, answers: [{ property: "p1", kind: "test", file: FILE, name: NAME, why: null }], plants: [], gaps: [] };
};
/** The same files, and a `stuck` text beside them. */
const mixed = (job: Job, stuck: string) => ({ ...complete(job), stuck });
/** A stop: a `stuck` text and empty lists. */
const stop = (job: Job, stuck: string) => {
  if (job === "Exam") return { stuck, files: [] };
  if (job === "AnswerMutants") return { stuck, files: [], answers: [], gaps: [] };
  return { stuck, files: [], answers: [], plants: [], gaps: [] };
};

const forge = () => {
  const unused = () => Effect.die("not used in this test");
  return Forge.of({
    canonical: unused,
    defaultBranch: unused,
    openPr: unused,
    prFor: unused,
    issue: () => Effect.succeed({ title: "Make a move once", body: "A repeated move is made twice.", open: true, url: `https://github.com/acme/moves/issues/${ISSUE}` }),
    issues: unused,
    comment: () => Effect.succeed({ url: `https://github.com/acme/moves/issues/${ISSUE}#issuecomment-1` }),
    closeIssue: unused,
    setLabel: () => Effect.void,
    pr: unused,
    login: unused,
    reviews: unused,
    checkRuns: unused,
    merge: unused,
  } as unknown as Forge["Service"]);
};

/** Runs the step with a writer that gives `forms` in order, and its last one again for any call after that. */
const run = async (job: Job, forms: ReadonlyArray<unknown>) => {
  const { root, runner, head } = world();
  const config: Config = {
    ...defaults,
    tests: { ...defaults.tests, run: ["node", runner, "{out}"] },
    mutation: { ...defaults.mutation, on: job === "AnswerMutants" },
  };
  const t: Target = { repo, issue: ISSUE, root, config };
  const calls: Array<LeanAsk> = [];
  const writer = Lean.of({
    run: (ask) => {
      calls.push(ask);
      const form = forms[Math.min(calls.length, forms.length) - 1];
      return Effect.succeed({ session: SESSION, form, usd: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    },
  });
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      const rules = rulesOf(config);
      let kept = yield* store.read(repo, ISSUE, rules);
      for (const event of history(job, head)) kept = yield* store.append(repo, ISSUE, kept, event, rules);
      expect(kept.lane._tag).toBe(job);
      const before = kept.events.length;
      const ended = yield* Effect.exit(next(t));
      const after = yield* store.read(repo, ISSUE, rules);
      const added = after.events.slice(before);
      return {
        root,
        calls,
        added,
        lane: after.lane,
        stops: added.flatMap((e) => (e._tag === "Stuck" ? [e.reason] : [])),
        turn: Exit.isSuccess(ended) ? ended.value : null,
      };
    }).pipe(Effect.provideService(Lean, writer), Effect.provideService(Forge, forge()), Effect.provide(testLayer.pipe(Layer.provide(MemoryLedger.layer())))),
  );
};
type Result = Awaited<ReturnType<typeof run>>;

/** The step's name as a word of its own. */
const named = (job: Job) => new RegExp(`\\b${job}\\b`);

/** The step went on with the writer's file: it is in the kept commit, its test ran there, and nothing stopped. */
const wentOn = (result: Result, label: string) => {
  expect(result.stops, label).toEqual([]);
  const written = result.added.flatMap((e) => (e._tag === "TestsWritten" ? [e] : []));
  expect(written, label).toHaveLength(1);
  expect(written[0]!.files, label).toContain(FILE);
  expect(git(result.root, "show", `${written[0]!.sha}:${FILE}`), label).toBe(TEXT);
  expect(written[0]!.checked, label).toEqual([{ property: "p1", result: "red" }]);
  expect(result.lane._tag, label).not.toBe("Parked");
};

it("p1 asks a writer in the same session which it means when its answer holds files and a stuck text", async () => {
  const stray = "tangerine draft";
  const meant = "the owner ruled this out";
  for (const job of jobs) {
    for (const refusedFirst of [false, true]) {
      const label = `${job}, ${refusedFirst ? "after a refused form" : "first answer"}`;
      // A form with no lists at all is refused in every step.
      const result = await run(job, [...(refusedFirst ? [{ stuck: null }] : []), mixed(job, stray), stop(job, meant)]);
      expect(result.calls, label).toHaveLength(refusedFirst ? 3 : 2);
      const question = result.calls.at(-1)!;
      expect(question.resume, label).toBe(SESSION);
      expect(question.prompt, label).toContain(stray);
      expect(question.prompt, label).toMatch(/\bfiles?\b/i);
      expect(question.prompt, label).toMatch(/\bstop/i);
      // Only the answer to the question is kept as a stop, never the mixed answer before it.
      expect(result.stops, label).toHaveLength(1);
      expect(result.stops[0], label).toContain(meant);
    }
  }
}, 120_000);

it("p2 goes on with the test writer's files when it answers the question with no stuck text", async () => {
  for (const job of ["Tests", "TestFindings"] as const) {
    const result = await run(job, [mixed(job, "draft"), complete(job)]);
    wentOn(result, job);
    expect(result.calls, job).toHaveLength(2);
  }
}, 120_000);

it("p3 stops after a second stuck text, with the step and the new text, and asks no third time", async () => {
  const again = "still a tangerine";
  for (const job of jobs) {
    for (const [kind, second] of [["with files", mixed(job, again)], ["without files", stop(job, again)]] as const) {
      const label = `${job}, ${kind}`;
      const result = await run(job, [mixed(job, "draft"), second]);
      expect(result.calls, label).toHaveLength(2);
      expect(result.stops, label).toHaveLength(1);
      expect(result.stops[0], label).toMatch(named(job));
      expect(result.stops[0], label).toContain(again);
      expect(result.lane, label).toMatchObject({ _tag: "Parked", reason: result.stops[0] });
      expect(result.added.map((e) => e._tag), label).toEqual(["Stuck"]);
    }
  }
}, 120_000);

it("p4 names the step beside the writer's own words in the stop the owner reads", async () => {
  const words = "draft: the owner's ruling and the plan disagree. Nothing was written.";
  for (const job of jobs) {
    const result = await run(job, [stop(job, words)]);
    expect(result.turn, job).toMatchObject({ mover: "person", step: "Parked" });
    const read = result.turn !== null && "ask" in result.turn ? result.turn.ask : "";
    expect(read, job).toContain(words);
    expect(read, job).toMatch(named(job));
  }
}, 120_000);

it("p5 still takes a good form after two refused ones that follow the question", async () => {
  for (const job of ["Tests", "TestFindings"] as const) {
    // The file is there, but no answer names the Property's test.
    const refused = { ...complete(job), answers: [] };
    const result = await run(job, [mixed(job, "draft"), refused, refused, complete(job)]);
    wentOn(result, job);
    expect(result.calls, job).toHaveLength(4);
  }
}, 120_000);
