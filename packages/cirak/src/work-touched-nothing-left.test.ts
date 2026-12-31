import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event, Lane } from "./lane.ts";
import { Lean, LeanError } from "./lean.ts";
import type { Report } from "./report.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { built, fixed, next, say, type Target } from "./work.ts";

// The owner sends back a needless change to the test writer's file (issue #22). With the file restored the kept work is
// right, so the fixer has nothing to commit. Real git origin, project folder and store; GitHub and the model are stand-ins.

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
const TEST = "src/a.test.ts";
const POSTS = "src/posts.ts";
const WRITERS = "// the writer's test\n";
const RIGHT = "export const post = () => 1;\n";

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

type Edits = Readonly<Record<string, string>>;
type World = { readonly root: string; readonly origin: string; readonly dir: string };

const commit = (at: string, edits: Edits): string => {
  mkdirSync(join(at, "src"), { recursive: true });
  for (const [path, text] of Object.entries(edits)) writeFileSync(join(at, path), text);
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", "a round");
  return sh(at, "rev-parse", "HEAD");
};

const tip = (w: World) => sh(w.root, "rev-parse", REF);

/** An origin with main, the project folder on main, and a lane at main's tip. */
const world = (): World => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-nothing-left-"));
  made.push(dir);
  const origin = join(dir, "origin.git");
  const root = join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  sh(root, "config", "user.email", "t@t");
  sh(root, "config", "user.name", "t");
  sh(root, "config", "commit.gpgsign", "false");
  commit(root, { [POSTS]: "export const post = () => 0;\n" });
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  sh(root, "update-ref", "refs/cirak/base", "HEAD");
  sh(root, "update-ref", REF, "HEAD");
  return { root, origin, dir };
};

/** An agent's fresh copy at the lane's head, with nothing changed yet. */
const copyOf = (w: World): string => {
  const at = join(mkdtempSync(join(w.dir, "copy-")), "copy");
  sh(w.root, "worktree", "add", "--detach", "--quiet", at, tip(w));
  return at;
};

/** Commits already on the lane when the test starts. */
const land = (w: World, edits: Edits): string => {
  const sha = commit(copyOf(w), edits);
  sh(w.root, "update-ref", REF, sha);
  return sha;
};

const config = {
  ...defaults,
  rounds: 3,
  prefix: "",
  agents: { ...defaults.agents, fix: defaults.agents.build },
  tests: { run: ["true"], includes: ["**/*.test.ts"] },
  mutation: { ...defaults.mutation, on: false },
  checks: [{ name: "ok", run: ["true"] }],
  install: [],
  within: 60,
} as unknown as Config;

const no = () => Effect.die("not used in this test");
const forge = Forge.of({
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
const lean = Lean.of({
  run: () => Effect.fail(new LeanError({ kind: "failed", why: "no model runs in this test", usd: null, usage: null })),
});

type Needs = Store | Forge | Lean;
type Hands = {
  readonly keep: (events: ReadonlyArray<unknown>) => Effect.Effect<void, unknown>;
  readonly read: () => Effect.Effect<Kept, unknown>;
  /** Runs one command, moved or refused, and answers the lane after it. */
  readonly then: (what: Effect.Effect<unknown, unknown, Needs>) => Effect.Effect<Lane, unknown>;
};

const play = (use: (h: Hands) => Effect.Effect<void, unknown>): Promise<void> => {
  const rules = rulesOf(config);
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      const read = () => store.read(repo, ISSUE, rules) as Effect.Effect<Kept, unknown>;
      yield* use({
        read,
        keep: (events) =>
          Effect.gen(function* () {
            let kept = yield* read();
            for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e as Event, rules);
          }) as Effect.Effect<void, unknown>,
        then: (what) =>
          Effect.gen(function* () {
            yield* Effect.exit(
              what.pipe(Effect.provideService(Store, store), Effect.provideService(Forge, forge), Effect.provideService(Lean, lean)) as Effect.Effect<unknown, unknown>,
            );
            return (yield* read()).lane;
          }),
      });
    }).pipe(Effect.provide(layer)) as Effect.Effect<void, unknown>,
  );
};

const report: Report = { summary: "nothing was left to change", deviations: [], notes: [] };

/** To the first build, with the writer's file on the lane. */
const toBuild = (w: World): ReadonlyArray<unknown> => {
  const sha = land(w, { [TEST]: WRITERS });
  return [
    { _tag: "Triaged", doneWhen: ["posts once"] },
    {
      _tag: "Planned",
      plan: "Post once",
      properties: [{ id: "p1", when: "a post is made", result: "it is posted once", why: "else it posts twice", behavior: "new", code: [] }],
    },
    { _tag: "PlanApproved" },
    { _tag: "TestsWritten", sha, files: [TEST], checked: [{ property: "p1", result: "red" }] },
  ];
};

describe("a send-back that leaves nothing to change", { timeout: 120_000 }, () => {
  it("p1: after a needless test edit is sent back, a fix round with nothing to commit goes on to the checks without parking", async () => {
    for (const step of ["build", "fix"] as const) {
      const w = world();
      const t: Target = { repo, issue: ISSUE, root: w.root, config };
      await play((h) =>
        Effect.gen(function* () {
          yield* h.keep(toBuild(w));
          if (step === "fix") {
            const sha = land(w, { [POSTS]: "export const post = () => 2;\n" });
            yield* h.keep([{ _tag: "Built" }, { _tag: "ChecksFailed", sha, output: "posts twice" }]);
          }

          // The code is right, and the writer's test was edited for no reason.
          const work = copyOf(w);
          commit(work, { [POSTS]: RIGHT, [TEST]: "// a needless edit\n" });
          const stopped = yield* h.then(step === "build" ? built(t, work, report) : fixed(t, work, report));
          expect(stopped._tag, step).toBe("AwaitTouchedOk");
          yield* h.then(say(t, { changes: "leave the test alone" }));
          expect((yield* h.then(next(t)))._tag, step).toBe("Fix");

          const head = tip(w);
          expect(sh(w.root, "show", `${head}:${TEST}`), step).toBe(WRITERS.trim());
          expect(sh(w.root, "show", `${head}:${POSTS}`), step).toBe(RIGHT.trim());

          // The fixer's copy is at the put-back commit, and it has nothing to add.
          expect((yield* h.then(fixed(t, copyOf(w), report)))._tag, step).toBe("Check");
          expect(tip(w), step).toBe(head);
          expect((yield* h.read()).events.map((e) => e._tag), step).not.toContain("Stuck");

          // The checks run for real on that commit. The review after them has no model, so what follows is not looked at.
          yield* h.then(next(t));
          expect((yield* h.read()).events, step).toContainEqual(expect.objectContaining({ _tag: "ChecksPassed", clean: true, sha: head }));
        }),
      );
    }
  });
});
