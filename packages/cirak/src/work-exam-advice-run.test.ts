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

// Review finding on #62: the rule-change review must keep the runner's advice on the event it saves,
// whether the review passes or fails.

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

/** An origin with main, and the project folder holding the rule changes' commit on top of main. */
const world = () => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-exam-run-"));
  made.push(dir);
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  mkdirSync(join(work, "src"));
  writeFileSync(join(work, "src", "rules.ts"), "export const rule = 1;\n");
  commit(work, "main");
  sh(work, "remote", "add", "origin", origin);
  sh(work, "push", "-q", "origin", "main");
  writeFileSync(join(work, "src", "rules.ts"), "export const rule = 2;\n");
  commit(work, "the rule changes");
  const head = sh(work, "rev-parse", "HEAD");
  sh(work, "reset", "-q", "--hard", "HEAD~1");
  return { root: work, head };
};

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const PR = 20;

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

const forgeAt = (head: string) => {
  const no = () => Effect.die("not used in this test");
  return Forge.of({
    canonical: no,
    defaultBranch: no,
    openPr: no,
    prFor: no,
    issue: () => Effect.succeed({ number: ISSUE, title: "Add a rule", body: "body", open: true, labels: [] }),
    issues: no,
    comment: () => Effect.succeed({ url: "https://github.com/acme/web/pull/20#issuecomment-1" }),
    closeIssue: no,
    setLabel: () => Effect.void,
    pr: () => Effect.succeed({ number: PR, state: "open", head }),
    login: no,
    reviews: no,
    checkRuns: no,
    merge: no,
  } as unknown as Forge["Service"]);
};

/** A runner that answers the first ask with the canned form, and has nothing after it. */
const runner = (form: unknown) => {
  let left: Array<unknown> = [form];
  return Lean.of({
    run: (_ask: LeanAsk) => {
      const next = left.shift();
      left = left;
      return next === undefined
        ? Effect.fail(new LeanError({ kind: "failed", why: "this fake runner has no more forms", usd: null, usage: null }))
        : Effect.succeed({ session: "s1", form: next, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 });
    },
  });
};

const place = { file: "src/rules.ts", first: 1, last: 1 };
const ADVICE = "the rule's wording could be shorter";
const point = (more: object) => ({
  kind: "code",
  source: "criterion",
  ref: "c1",
  file: null,
  fault: ADVICE,
  at: place,
  proof: "read the line",
  wants: "a shorter sentence",
  seen: "read",
  blocking: false,
  ...more,
});

const passing = {
  rows: [{ id: "c1", grade: "pass", where: [place], says: "read the changed line", limit: null }],
  findings: [point({})],
  skipped: [],
  gaps: [],
};
const failing = {
  rows: [{ id: "c1", grade: "fail", where: [], says: "read the changed line", limit: null }],
  findings: [point({ fault: "the rule says the opposite of the plan", wants: "the rule the plan lists", blocking: true, breaks: "line" }), point({})],
  skipped: [],
  gaps: [],
};

const reviewWith = async (form: unknown): Promise<ReadonlyArray<Event>> => {
  const { root, head } = world();
  const config = configOf();
  const rules = rulesOf(config);
  const t: Target = { repo, issue: ISSUE, root, config };
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      let kept: Kept = yield* store.read(repo, ISSUE, rules);
      const events: ReadonlyArray<Event> = [
        { _tag: "Triaged", doneWhen: ["it works"] },
        { _tag: "Planned", plan: "the plan", exam: [{ path: "src/rules.ts", change: "add a rule", why: "the owner asked" }] } as Event,
        { _tag: "PlanApproved" },
        { _tag: "ExamLanded", pr: PR, sha: head, files: ["src/rules.ts"] },
      ];
      for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e, rules);
      yield* Effect.exit(next(t));
      return (yield* store.read(repo, ISSUE, rules)).events;
    }).pipe(
      Effect.provideService(Forge, forgeAt(head)),
      Effect.provideService(Lean, runner(form)),
      Effect.provide(layer),
    ) as Effect.Effect<ReadonlyArray<Event>, unknown, never>,
  );
};

describe("the rule-change review keeps the runner's advice", () => {
  it("p5: a passing form with advice saves ExamReviewed with that advice, and a failing one saves ExamRedo with it", async () => {
    const passed = await reviewWith(passing);
    const reviewed = passed.find((e) => e._tag === "ExamReviewed");
    expect(reviewed?._tag).toBe("ExamReviewed");
    if (reviewed?._tag !== "ExamReviewed") throw new Error("no ExamReviewed");
    expect((reviewed.advice ?? []).join("\n")).toContain(ADVICE);

    const failed = await reviewWith(failing);
    const redo = failed.find((e) => e._tag === "ExamRedo");
    expect(redo?._tag).toBe("ExamRedo");
    if (redo?._tag !== "ExamRedo") throw new Error("no ExamRedo");
    expect((redo.findings ?? []).join("\n")).toContain("the rule says the opposite of the plan");
    expect((redo.advice ?? []).join("\n")).toContain(ADVICE);
  });
});
