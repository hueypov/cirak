import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import { Lean, type LeanAsk, LeanError, layer as leanLayer } from "./lean.ts";
import { Store, testLayer } from "./store.ts";
import { next, type Target } from "./work.ts";

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lean-ask-again-"));
  vi.stubEnv("CIRAK_HOME", join(dir, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const forge = Forge.of({
  issue: () => Effect.succeed({ number: ISSUE, title: "Post once", body: "posts once", open: true, labels: [], url: "", comments: [] }),
  issues: () => Effect.succeed([]),
  comment: () => Effect.succeed({ url: "" }),
  setLabel: () => Effect.void,
} as unknown as Forge["Service"]);

/** Plays triage: the first form is refused, and every ask after it in that session fails as `kind`. */
const triage = async (kind: LeanError["kind"]) => {
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-C", join(dir, "work"), ...args], { stdio: "ignore" });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(dir, "origin.git")]);
  execFileSync("git", ["init", "-q", "-b", "main", join(dir, "work")]);
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "main");
  git("remote", "add", "origin", join(dir, "origin.git"));
  git("push", "-q", "origin", "main");
  const asks: Array<LeanAsk> = [];
  const failed = Effect.fail(new LeanError({ kind, why: `it ended: ${kind}`, usd: null, usage: null }));
  const lean = Lean.of({
    run: (ask) => {
      asks.push(ask);
      return ask.model === "claude:first" && ask.resume === null
        ? Effect.succeed({ session: "s", form: {}, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 })
        : failed;
    },
  });
  const agents = { ...defaults.agents, triage: { ...defaults.agents.triage, model: "claude:first", backup: "claude:second" } };
  const t: Target = { repo, issue: ISSUE, root: join(dir, "work"), config: { ...defaults, agents } };
  const kept = await Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.exit(next(t));
      return yield* (yield* Store).read(repo, ISSUE, rulesOf(t.config));
    }).pipe(
      Effect.provideService(Forge, forge),
      Effect.provideService(Lean, lean),
      Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
    ),
  );
  return { models: asks.map((ask) => ask.model), event: kept.events[0] };
};

describe("asking again after a refused form", () => {
  it("stops the lane at the dollar budget, without the backup", async () => {
    const { models, event } = await triage("budget");
    expect(models).toEqual(["claude:first", "claude:first"]);
    expect(event).toMatchObject({ _tag: "Stuck", reason: expect.stringContaining("asking again failed: it ended: budget") });
  }, 30_000);

  it("says how each model ended when the backup fails too", async () => {
    const { models, event } = await triage("failed");
    expect(models).toEqual(["claude:first", "claude:first", "claude:second"]);
    expect(event).toMatchObject({
      _tag: "Stuck",
      reason: expect.stringMatching(/failed on every model\. claude:first: the form was refused [^]*it ended: failed; claude:second: it ended: failed/),
    });
  }, 30_000);
});

it("a lean run on an account with no login folder fails, and never runs on the login around it", async () => {
  const failure = await Effect.runPromise(
    Lean.pipe(
      Effect.flatMap((lean) =>
        lean.run({ cwd: dir, model: "second:m", account: { provider: "claude", t3: "x", configDir: null }, effort: null, budget: null, tools: [], prompt: "", form: {}, resume: null }),
      ),
      Effect.flip,
      Effect.provide(leanLayer),
    ),
  );
  expect(failure.why).toContain("second is not claude, codex or an account with a provider and a config_dir");
});
