import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type Config, rulesOf } from "./config.ts";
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

const repo: Repo = { owner: "acme", name: "totals" };
const ISSUE = 39;
const PR = 20;
const DECISION = "Use SQLite instead:\n\n```ts\nopen('totals.db')\n```";

const agent = { model: "claude:test", backup: "claude:test", effort: null, budget: null };
const config = {
  rounds: 3,
  prefix: "",
  ship: { ask: false },
  tests: { run: null },
  mutation: { on: false },
  checks: [{ name: "ok", run: ["true"] }],
  exam: [],
  install: [],
  within: 60,
  agents: { triage: agent, plan: agent, review: agent },
} as unknown as Config;

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (cwd: string, message: string) => {
  sh(cwd, "add", "-A");
  sh(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", message);
};

/** An origin with main, and a project folder whose lane ref holds one commit on top of main. */
const world = () => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-comments-"));
  made.push(dir);
  const origin = join(dir, "origin.git");
  const root = join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "totals.ts"), "export const total = 1;\n");
  commit(root, "main");
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  writeFileSync(join(root, "src", "totals.ts"), "export const total = 2;\n");
  commit(root, "the work");
  const head = sh(root, "rev-parse", "HEAD");
  sh(root, "update-ref", `refs/cirak/lane/${ISSUE}`, head);
  sh(root, "reset", "-q", "--hard", "HEAD~1");
  return { root, head };
};

const forgeAt = (head: string) => {
  const no = () => Effect.die("not used in this test");
  return Forge.of({
    canonical: no,
    defaultBranch: no,
    openPr: no,
    prFor: no,
    issue: () =>
      Effect.succeed({
        title: "Keep the totals",
        body: "Store the totals in a file.",
        url: "https://github.com/acme/totals/issues/39",
        open: true,
        comments: [{ login: "ada", association: "OWNER", at: "2026-03-02T10:00:00Z", body: DECISION }],
      }),
    issues: () => Effect.succeed([]),
    comment: () => Effect.succeed({ url: "https://github.com/acme/totals/issues/39#issuecomment-1" }),
    closeIssue: no,
    setLabel: () => Effect.void,
    pr: () => Effect.succeed({ url: "https://github.com/acme/totals/pull/20", state: "open", head, branch: "rules", merged: null }),
    login: no,
    reviews: no,
    checkRuns: no,
    merge: no,
  } as unknown as Forge["Service"]);
};

/** Runs the lane's next step after `events`, and answers the first prompt its agent was sent. */
const promptAfter = async (eventsAt: (head: string) => ReadonlyArray<Event>, step: string): Promise<string> => {
  const { root, head } = world();
  const t: Target = { repo, issue: ISSUE, root, config };
  const rules = rulesOf(config);
  const prompts: Array<string> = [];
  const lean = Lean.of({
    run: (ask: LeanAsk) => {
      prompts.push(ask.prompt);
      return Effect.fail(new LeanError({ kind: "failed", why: "this fake runner gives no form", usd: null, usage: null }));
    },
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      let kept: Kept = yield* store.read(repo, ISSUE, rules);
      for (const event of eventsAt(head)) kept = yield* store.append(repo, ISSUE, kept, event, rules);
      expect(kept.lane._tag).toBe(step);
      yield* Effect.exit(next(t));
    }).pipe(
      Effect.provideService(Forge, forgeAt(head)),
      Effect.provideService(Lean, lean),
      Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
    ) as Effect.Effect<void, unknown, never>,
  );
  if (prompts[0] === undefined) throw new Error(`the ${step} step sent its agent nothing`);
  return prompts[0];
};

const triaged: Event = { _tag: "Triaged", doneWhen: ["a total is kept"] };

it("p1: triage, plan, review and rule-change review each send their agent a decision written only in a comment", async () => {
  const steps: Readonly<Record<string, (head: string) => ReadonlyArray<Event>>> = {
    Triage: () => [],
    Plan: () => [triaged],
    Review: (head) => [triaged, { _tag: "Planned", plan: "the plan" }, { _tag: "PlanApproved" }, { _tag: "Built" }, { _tag: "ChecksPassed", sha: head }],
    ExamReview: (head) => [
      triaged,
      { _tag: "Planned", plan: "the plan", exam: [{ path: "src/totals.ts", change: "add a rule", why: "the owner asked" }] },
      { _tag: "PlanApproved" },
      { _tag: "ExamLanded", pr: PR, sha: head, files: ["src/totals.ts"] },
    ],
  };
  const missed: Array<string> = [];
  for (const [step, events] of Object.entries(steps)) {
    const prompt = await promptAfter(events, step);
    // The prompt is the one that shows this issue.
    expect(prompt, step).toContain("Store the totals in a file.");
    if (!prompt.includes(DECISION)) missed.push(step);
  }
  expect(missed).toEqual([]);
}, 60_000);
