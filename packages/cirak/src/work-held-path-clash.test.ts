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
import { reviewForm } from "./review.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { writerForm } from "./testwriter.ts";
import { built, type Next, next, say, type Target } from "./work.ts";

// A later task's tests are held back until its build (issue #171). Meanwhile another file can come to the same path, from
// the default branch or from a builder with the owner's yes. Each lane here runs on a real git origin, project folder and
// store. Only GitHub and the model are stand-ins.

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
const A = "src/a.test.ts";
/** The path of the test held for the second task. */
const B = "src/b.test.ts";

const testOf = (title: string, name: string, from: string) =>
  `import { ${name} } from "./${from}";\nimport { it } from "vitest";\nit("${title}", () => void ${name});\n`;
const A_TEXT = testOf("p1 works", "postOnce", "posts.ts");
const B_TEXT = testOf("p2 works", "pin", "pin.ts");
const POSTED = "export const post = () => 1;\nexport const postOnce = () => 1;\n";

/** The other file at the held path. It compiles on main and on the lane, so no check speaks of it. */
const OTHER_TITLE = "someone else's test of posting";
const OTHER = testOf(OTHER_TITLE, "post", "posts.ts");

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
  mkdirSync(join(at, "src"), { recursive: true });
  for (const [path, text] of Object.entries(edits)) writeFileSync(join(at, path), text);
};
const commit = (at: string, message: string) => {
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", message);
};

/** An origin with main, the project folder on main, and the two commands outside both. */
const world = (): World => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-clash-"));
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

/** A file's text at the lane's head, or null when it has none there. */
const textOn = (w: World, path: string): string | null =>
  sh(w.root, "ls-tree", "-r", "--name-only", REF).split("\n").includes(path)
    ? execFileSync("git", ["-C", w.root, "show", `${REF}:${path}`], { encoding: "utf8" })
    : null;

/** An agent's round: its own copy at the lane's head, changed and committed. */
const round = (w: World, edits: Edits): string => {
  const at = join(mkdtempSync(join(w.dir, "copy-")), "copy");
  sh(w.root, "worktree", "add", "--detach", "--quiet", at, REF);
  write(at, edits);
  commit(at, "a round");
  return at;
};

const configOf = (w: World): Config =>
  ({
    ...defaults,
    rounds: 3,
    prefix: "",
    tests: { run: [process.execPath, join(w.dir, "runner.mjs"), "{out}"], includes: ["**/*.test.ts"] },
    mutation: { ...defaults.mutation, on: false },
    checks: [{ name: "types", run: [process.execPath, join(w.dir, "types.mjs")] }],
    install: [],
    within: 60,
  }) as unknown as Config;

const forgeOf = (comments: Array<string>) => {
  const no = () => Effect.die("not used in this test");
  return Forge.of({
    canonical: no,
    defaultBranch: no,
    openPr: no,
    prFor: no,
    issue: () => Effect.succeed({ number: ISSUE, title: "Post once", body: "posts once", open: true, labels: [], url: "https://github.com/acme/web/issues/58" }),
    issues: no,
    comment: (...args: ReadonlyArray<unknown>) => {
      comments.push(args.map(String).join("\n"));
      return Effect.succeed({ url: "https://github.com/acme/web/issues/58#issuecomment-1" });
    },
    closeIssue: no,
    setLabel: () => Effect.void,
    pr: no,
    login: no,
    reviews: no,
    checkRuns: no,
    merge: no,
  } as unknown as Forge["Service"]);
};

/** The writer's form: one test file for each of the two tasks. */
const DRAFT = {
  files: [
    { path: A, text: A_TEXT },
    { path: B, text: B_TEXT },
  ],
  answers: [A, B].map((file, i) => ({ property: `p${i + 1}`, kind: "test", file, name: `p${i + 1} works`, why: null })),
  plants: [],
  gaps: [],
};
/** The reviewer's sheet that passes the first task. */
const PASSING = {
  rows: [{ id: "c1", grade: "pass", where: [{ file: POSTS, first: 1, last: 1 }], says: "read the line", limit: null }],
  findings: [],
  skipped: [],
  gaps: [],
};

const PLANNED: ReadonlyArray<unknown> = [
  { _tag: "Triaged", doneWhen: ["post works", "pin works"] },
  {
    _tag: "Planned",
    plan: "Build each part.",
    properties: ["post", "pin"].map((title, i) => ({
      id: `p${i + 1}`,
      when: `${title} is used`,
      result: "it works",
      why: "else it is lost",
      behavior: "new",
      code: [],
      task: i + 1,
    })),
    tasks: [
      { title: "post", criteria: ["c1"], files: [POSTS] },
      { title: "pin", criteria: ["c2"], files: ["src/pin.ts"] },
    ],
  },
  { _tag: "PlanApproved" },
];

type Clash = "none" | "merged on main" | "accepted by the owner";
type Ended = {
  readonly lane: Lane;
  /** What is at the held path at the lane's head. */
  readonly text: string | null;
  /** Each line that names the held path, of what the lane told anyone since the other file came. Commit ids are masked. */
  readonly told: ReadonlyArray<string>;
};

/** Runs a lane from its approved plan, through the first task's build, to where it next needs an agent or a person. */
const run = (clash: Clash): Promise<Ended> => {
  const w = world();
  const config = configOf(w);
  const t: Target = { repo, issue: ISSUE, root: w.root, config };
  const rules = rulesOf(config);
  const drafts: Array<unknown> = [DRAFT];
  const sheets: Array<unknown> = [PASSING];
  const comments: Array<string> = [];
  const forge = forgeOf(comments);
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
      const act = (what: unknown) =>
        Effect.exit(
          (what as Effect.Effect<unknown, unknown, Store | Forge | Lean>).pipe(
            Effect.provideService(Store, store),
            Effect.provideService(Forge, forge),
            Effect.provideService(Lean, lean),
          ) as Effect.Effect<unknown, unknown>,
        );
      const read = () => store.read(repo, ISSUE, rules) as Effect.Effect<Kept, unknown>;
      const goOn = () =>
        Effect.gen(function* () {
          const exit = yield* act(next(t));
          return Exit.isSuccess(exit) ? (exit.value as Next) : null;
        });

      let kept = yield* read();
      for (const e of PLANNED) kept = yield* store.append(repo, ISSUE, kept, e as Event, rules);
      expect((yield* goOn())?.step, clash).toBe("Build");
      expect(textOn(w, B), clash).toBeNull();

      const work = round(w, { [POSTS]: POSTED, ...(clash === "accepted by the owner" ? { [B]: OTHER } : {}) });
      yield* act(built(t, work, { summary: "done", deviations: [], notes: [] }));
      if (clash === "accepted by the owner") {
        expect((yield* read()).lane._tag, clash).toBe("AwaitTouchedOk");
        yield* act(say(t, "approve"));
        expect(textOn(w, B), clash).toBe(OTHER);
      }
      expect((yield* read()).lane, clash).toMatchObject({ _tag: "Check", task: 0 });
      if (clash === "merged on main") mergeElsewhere(w, { [B]: OTHER });

      const before = comments.length;
      const now = yield* goOn();
      expect(now, clash).not.toBeNull();
      const words = now?.mover === "agent" ? now.brief : now?.mover === "person" ? now.ask : "";
      const told = [...comments.slice(before), words]
        .join("\n")
        .split("\n")
        .filter((line) => line.includes(B))
        .map((line) => line.replaceAll(w.dir, "<dir>").replace(/\b[0-9a-f]{7,40}\b/g, "<sha>"));
      return { lane: (yield* read()).lane, text: textOn(w, B), told };
    }).pipe(Effect.provide(layer)) as Effect.Effect<Ended, unknown>,
  );
};

describe("another file at the path of a held test", { timeout: 120_000 }, () => {
  it("p1: a file from main, or one the owner accepted, at a held path is not silently replaced when the task's tests are given", async () => {
    // With no other file there, the second task's build starts on the writer's test.
    const usual = await run("none");
    expect(usual.lane).toMatchObject({ _tag: "Build", task: 1 });
    expect(usual.text).toBe(B_TEXT);

    for (const clash of ["merged on main", "accepted by the owner"] as const) {
      const { lane, text, told } = await run(clash);
      // The other test is still there. Only a lane that has not taken main in yet may lack it, and then no build starts.
      if (clash === "merged on main" && text === null) expect(lane._tag, clash).not.toBe("Build");
      else expect(text, clash).toContain(OTHER_TITLE);
      // Someone is told: a line names the file that a lane with no clash does not say.
      expect(told.filter((line) => !usual.told.includes(line)), clash).not.toEqual([]);
    }
  });
});
