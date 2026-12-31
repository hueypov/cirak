import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, ForgeError, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean, type LeanAsk } from "./lean.ts";
import { Store, testLayer } from "./store.ts";
import { branchOf, fixed, next, say, type Target } from "./work.ts";

// What a take-over does to a fixer, to a reopened issue, and to a step whose checks still run (issue #187). Git, the
// store and the checks are real. GitHub is a stand-in that lists every write, and the model one that counts its runs.
// The check itself leaves a file behind while it runs; from then on GitHub's answer about the assignee is another.

// No test reads this machine's own Claude logs.
vi.mock("./logs.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./logs.ts")>()),
  childSpends: () => [],
}));

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 180;
const PR = 7;
const ME = "ada-signed-in";
const BORA = "bora-other";
const CEM = "cem-third";
const WORK = "src/posts.ts";
const RULES = "AGENTS.md";
const DOWN = "GitHub said 502: Bad gateway";
const takeBack = (...logins: ReadonlyArray<string>) => `cirak operator --issue ${ISSUE} --take-issue ${logins.join(",")} --take-over`;

const made: Array<string> = [];
beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), "cirak-late-home-"));
  made.push(home);
  vi.stubEnv("CIRAK_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const commit = (at: string, file: string, text: string): string => {
  mkdirSync(dirname(join(at, file)), { recursive: true });
  writeFileSync(join(at, file), text);
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", "change");
  return sh(at, "rev-parse", "HEAD");
};

type World = {
  readonly origin: string;
  readonly copy: string;
  readonly sha: string;
  readonly target: Target;
  /** There once a check has run. */
  readonly ran: string;
};

/** A project with a bare origin, and PR 7 with one commit that changes `file`. Its one check ends green or red. */
const world = (file: string, checks: "green" | "red" = "green"): World => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-late-"));
  made.push(dir);
  const origin = join(dir, "r.git");
  const root = join(dir, "r");
  const copy = join(dir, "copy");
  const ran = join(dir, "check-ran");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  sh(root, "config", "user.email", "t@t");
  sh(root, "config", "user.name", "t");
  sh(root, "config", "commit.gpgsign", "false");
  commit(root, WORK, "export const post = () => 0;\n");
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  sh(root, "fetch", "-q", "origin", "+refs/heads/main:refs/cirak/base");
  sh(root, "worktree", "add", "--detach", "--quiet", copy, "main");
  const sha = commit(copy, file, "export const post = () => 1;\n");
  sh(root, "update-ref", `refs/cirak/lane/${ISSUE}`, sha);
  const config: Config = {
    ...defaults,
    prefix: "",
    github: "none",
    rounds: 3,
    within: 60,
    install: [],
    checks: [{ name: "posts", run: ["sh", "-c", `touch '${ran}'; exit ${checks === "green" ? 0 : 1}`] }],
    mutation: { ...defaults.mutation, on: false },
  };
  const target: Target = { repo, issue: ISSUE, root, config };
  const branch = `refs/heads/${branchOf(target)}`;
  sh(root, "push", "-q", "origin", `${sha}:${branch}`);
  // As GitHub does, the PR's own ref follows its branch.
  sh(origin, "symbolic-ref", `refs/pull/${PR}/head`, branch);
  return { origin, copy, sha, target, ran };
};

type Said = ReadonlyArray<string> | "down";
type End = { readonly open: boolean; readonly merged: number | null };

/** `assigned`: who has the issue. `later`: the same once a check has run; "down" when GitHub does not answer. */
const github = (w: World, assigned: ReadonlyArray<string>, later: Said = assigned, end: End = { open: true, merged: null }) => {
  const writes: Array<string> = [];
  const asks: Array<LeanAsk> = [];
  const wrote = <A>(name: string, answer: A) =>
    Effect.sync(() => {
      writes.push(name);
      return answer;
    });
  const forge = Forge.of({
    login: () => Effect.succeed(ME),
    canonical: (r: Repo) => Effect.succeed(r),
    defaultBranch: () => Effect.succeed("main"),
    issues: () => Effect.succeed([]),
    reviews: () => Effect.succeed([]),
    checkRuns: () => Effect.succeed([]),
    prFor: () => Effect.succeed(null),
    issue: () => Effect.succeed({ title: "Post once", body: "posts once", open: end.open, url: `https://github.com/o/r/issues/${ISSUE}`, comments: [] }),
    issueEnd: () => Effect.succeed(end),
    assignees: () =>
      Effect.suspend(() => {
        const now = existsSync(w.ran) ? later : assigned;
        return now === "down" ? Effect.fail(new ForgeError({ operation: "assignees", why: DOWN })) : Effect.succeed([...now]);
      }),
    assign: () => wrote("assign", undefined),
    unassign: () => wrote("unassign", undefined),
    comment: () => wrote("comment", { url: `https://github.com/o/r/issues/${ISSUE}#issuecomment-1` }),
    setLabel: () => wrote("setLabel", undefined),
    closeIssue: () => wrote("closeIssue", undefined),
    closePr: () => wrote("closePr", undefined),
    editPr: () => wrote("editPr", undefined),
    openPr: () => wrote("openPr", PR),
    merge: () => wrote("merge", "c".repeat(40)),
    postStatus: () => wrote("postStatus", undefined),
    pr: () =>
      Effect.sync(() => ({
        head: sh(w.origin, "rev-parse", `refs/heads/${branchOf(w.target)}`),
        branch: branchOf(w.target),
        state: "open",
        merged: null,
        url: `https://github.com/o/r/pull/${PR}`,
      })),
  } as unknown as Forge["Service"]);
  const lean = Lean.of({
    run: (ask: LeanAsk) =>
      Effect.sync(() => {
        asks.push(ask);
        // A review that passes the one rule change.
        const form = {
          rows: [{ id: "c1", grade: "pass", where: [{ file: RULES, first: 1, last: 1 }], says: "read the changed line", limit: null }],
          findings: [],
          skipped: [],
          gaps: [],
        };
        return { session: "s1", form, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 };
      }),
  } as unknown as Lean["Service"]);
  return { forge, lean, writes, asks, statuses: () => writes.filter((name) => name === "postStatus") };
};
type Hub = ReturnType<typeof github>;
type Needs = Store | Forge | Lean;

/** Runs `what` `times` times on a fresh ledger whose lane holds `events`: each refusal's line (null: not refused), and the lane before and after. */
const play = (w: World, hub: Hub, events: ReadonlyArray<Event>, what: Effect.Effect<unknown, unknown, Needs>, times = 1) => {
  const rules = rulesOf(w.target.config);
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      let before = yield* store.read(repo, ISSUE, rules);
      for (const event of events) before = yield* store.append(repo, ISSUE, before, event, rules);
      const whys: Array<string | null> = [];
      for (let i = 0; i < times; i++) {
        const got = yield* what.pipe(Effect.result);
        whys.push(got._tag === "Failure" ? String((got.failure as { readonly why?: unknown }).why ?? got.failure) : null);
      }
      return { whys, before, after: yield* store.read(repo, ISSUE, rules) };
    }).pipe(Effect.provideService(Forge, hub.forge), Effect.provideService(Lean, hub.lean), Effect.provide(layer)),
  );
};

const toBuild: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once" },
  { _tag: "PlanApproved" },
];
const parked: ReadonlyArray<Event> = [...toBuild, { _tag: "Stuck", reason: "the builder needs a person" }];
const toFix = (sha: string): ReadonlyArray<Event> => [...toBuild, { _tag: "Built", pr: PR }, { _tag: "ChecksFailed", sha, output: "it posts twice" }];
const toShip = (sha: string): ReadonlyArray<Event> => [
  ...toBuild,
  { _tag: "Built", summary: "posts once", pr: PR },
  { _tag: "ChecksPassed", sha },
  { _tag: "ReviewPassed", sha, judged: [{ id: "c1", version: 1 }] },
];
const toExamReview = (sha: string): ReadonlyArray<Event> => [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once", exam: [{ path: RULES, change: "ask for one post", why: "the owner asked" }] },
  { _tag: "PlanApproved" },
  { _tag: "ExamLanded", pr: PR, sha, files: [RULES] },
];
const toExamMerge = (sha: string): ReadonlyArray<Event> => [...toExamReview(sha), { _tag: "ExamReviewed", sha }, { _tag: "ExamApproved" }];

const merges = [
  { step: "Ship", file: WORK, to: toShip },
  { step: "ExamMerge", file: RULES, to: toExamMerge },
] as const;

describe("a take-over that an agent or a running check meets", { timeout: 60_000 }, () => {
  it("p1: a fixer refused on a taken issue is told who has it and to stop, and gets no take-back command", async () => {
    const w = world(WORK);
    commit(w.copy, WORK, "export const post = () => 2;\n");
    const hub = github(w, [BORA]);
    const { whys, before } = await play(w, hub, toFix(w.sha), fixed(w.target, w.copy, { summary: "done", deviations: [], notes: [] }));
    expect(before.lane._tag, "the fixture").toBe("Fix");
    const why = whys[0];
    expect(why).toContain(BORA);
    expect(why!.trim()).not.toMatch(/[\r\n]/);
    expect(why).not.toContain("cirak operator");
    expect(why).not.toContain("--take-issue");
    expect(why).toMatch(/\bstop\b/i);
  });

  it("p2: next and resume refused on a taken, open issue still give the owner the whole take-back command", async () => {
    const w = world(WORK);
    for (const logins of [[BORA], [BORA, CEM]]) {
      for (const [label, events, what] of [
        ["next at triage", [], next(w.target)],
        ["next at the build", toBuild, next(w.target)],
        ["next at the fix", toFix(w.sha), next(w.target)],
        ["resume", parked, say(w.target, "resume")],
      ] as ReadonlyArray<readonly [string, ReadonlyArray<Event>, Effect.Effect<unknown, unknown, Needs>]>) {
        const { whys } = await play(w, github(w, logins), events, what);
        expect(whys[0], `${label}, ${logins.join(" + ")}`).toContain(takeBack(...logins));
      }
    }
  });

  it("p5: resume on a taken issue that was merged once and is open again says open, not merged, and gives the take-back command", async () => {
    const w = world(WORK);
    const { whys } = await play(w, github(w, [BORA], [BORA], { open: true, merged: 15 }), parked, say(w.target, "resume"));
    expect(whys[0]).toContain(BORA);
    expect(whys[0]).toMatch(/still open/i);
    expect(whys[0]).not.toMatch(/\bmerged\b/i);
    expect(whys[0]).toContain(takeBack(BORA));
  });

  it("p6: a take-over while the checks run at either merge step posts no status, whether they end green or red", async () => {
    for (const { step, file, to } of merges) {
      for (const checks of ["green", "red"] as const) {
        const label = `${step}, ${checks}`;
        const w = world(file, checks);
        const hub = github(w, [ME], [BORA]);
        const events = to(w.sha);
        const { whys, before, after } = await play(w, hub, events, next(w.target));
        expect(before.lane._tag, "the fixture").toBe(step);
        expect(existsSync(w.ran), `${label}: the checks ran`).toBe(true);
        expect(hub.statuses(), label).toEqual([]);
        // The command is refused, and the lane stays where it was.
        expect(whys[0], label).toContain(BORA);
        expect(after.lane._tag, label).toBe(step);
        expect(after.events, label).toHaveLength(events.length);
      }
    }
  });

  it("p7: a take-over while the checks run before the rule changes' review refuses next twice, with no model run, write or event", async () => {
    const w = world(RULES);
    const hub = github(w, [ME], [BORA]);
    const events = toExamReview(w.sha);
    const { whys, before, after } = await play(w, hub, events, next(w.target), 2);
    expect(before.lane._tag, "the fixture").toBe("ExamReview");
    expect(existsSync(w.ran), "the checks ran").toBe(true);
    expect(hub.asks).toHaveLength(0);
    expect(after.lane._tag).toBe("ExamReview");
    expect(after.events).toHaveLength(events.length);
    expect(hub.writes).toEqual([]);
    expect(whys).toHaveLength(2);
    for (const why of whys) {
      expect(why).toContain(BORA);
      expect(why).toContain(takeBack(BORA));
      expect(why!.trim()).not.toMatch(/[\r\n]/);
    }
  });

  it("p8: when GitHub stops saying who is assigned while the checks run, next is refused with its reason, with no status and no model run", async () => {
    for (const { step, file, to } of [...merges, { step: "ExamReview", file: RULES, to: toExamReview }]) {
      const w = world(file);
      const hub = github(w, [ME], "down");
      const events = to(w.sha);
      const { whys, before, after } = await play(w, hub, events, next(w.target));
      expect(before.lane._tag, "the fixture").toBe(step);
      expect(existsSync(w.ran), `${step}: the checks ran`).toBe(true);
      expect(hub.statuses(), step).toEqual([]);
      expect(hub.asks, step).toHaveLength(0);
      expect(whys[0], step).toContain(DOWN);
      // Refused, not stopped: a Stuck event would park the lane.
      expect(after.lane._tag, step).toBe(step);
      expect(after.events, step).toHaveLength(events.length);
    }
  });
});
