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
import { next, rate, type Target } from "./work.ts";

// Review finding on #62 (c8): the real review step must give the runner this lane's saved noise ratings.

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

/** An origin with main, and the project folder whose lane ref holds one commit on top of main. */
const world = (issue: number) => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-noise-run-"));
  made.push(dir);
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  mkdirSync(join(work, "src"));
  writeFileSync(join(work, "src", "lock.ts"), "export const lease = 1;\n");
  commit(work, "main");
  sh(work, "remote", "add", "origin", origin);
  sh(work, "push", "-q", "origin", "main");
  writeFileSync(join(work, "src", "lock.ts"), "export const lease = 2;\n");
  commit(work, "the lane");
  const head = sh(work, "rev-parse", "HEAD");
  sh(work, "update-ref", `refs/cirak/lane/${issue}`, head);
  sh(work, "reset", "-q", "--hard", "HEAD~1");
  return { root: work, head };
};

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const OLD = "9".repeat(40);

const configOf = () =>
  ({
    rounds: 3,
    prefix: "",
    ship: { ask: false },
    tests: { run: null },
    mutation: { on: false },
    checks: [{ name: "ok", run: ["true"] }],
    install: [],
    within: 60,
    agents: { review: { model: "claude:test", backup: "claude:test", effort: null, budget: null } },
  }) as unknown as Config;

const no = () => Effect.die("not used in this test");
const forge = Forge.of({
  canonical: no,
  defaultBranch: no,
  openPr: no,
  prFor: no,
  issue: () => Effect.succeed({ number: ISSUE, title: "Free a lane when its lease runs out", body: "body", open: true, labels: [] }),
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

/** A runner that keeps each prompt and has no form to give. */
const runner = (prompts: Array<string>) =>
  Lean.of({
    run: (ask: LeanAsk) => {
      prompts.push(ask.prompt);
      return Effect.fail(new LeanError({ kind: "failed", why: "this fake runner gives no form", usd: null, usage: null }));
    },
  });

const fixText = "[bug] src/lock.ts:1 — the lease never expires — shows: ran it — wants: an expired lease frees the lane";
const noiseText = "[tests-prove-it] src/lock.ts:1 — the test could assert the exact message — shows: read it — wants: the whole message";

describe("the review step gives the runner this lane's noise", () => {
  it("p3: a point the owner rated noise reaches the prompt the runner gets", async () => {
    const { root, head } = world(ISSUE);
    const config = configOf();
    const rules = rulesOf(config);
    const t: Target = { repo, issue: ISSUE, root, config };
    const append = (events: ReadonlyArray<Event>) =>
      Effect.gen(function* () {
        const store = yield* Store;
        let kept: Kept = yield* store.read(repo, ISSUE, rules);
        for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e, rules);
        return kept;
      });
    const prompts: Array<string> = [];
    const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* append([
          { _tag: "Triaged", doneWhen: ["an expired lease frees the lane"] },
          { _tag: "Planned", plan: "the plan" },
          { _tag: "PlanApproved" },
          { _tag: "Built" },
          { _tag: "ChecksPassed", sha: OLD },
          { _tag: "ReviewFailed", sha: OLD, findings: [fixText, noiseText] } as Event,
        ]);
        yield* rate(t, 1, "fix");
        yield* rate(t, 2, "noise");
        yield* append([{ _tag: "Fixed" } as Event, { _tag: "ChecksPassed", sha: head }]);
        yield* Effect.exit(next(t));
      }).pipe(
        Effect.provideService(Forge, forge),
        Effect.provideService(Lean, runner(prompts)),
        Effect.provide(layer),
      ) as Effect.Effect<void, unknown, never>,
    );
    expect(prompts.length).toBeGreaterThan(0);
    expect(prompts[0]).toContain(noiseText);
  });
});
