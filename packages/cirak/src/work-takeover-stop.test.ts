import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, ForgeError, type Repo } from "./forge.ts";
import { triageForm } from "./intake.ts";
import type { Event } from "./lane.ts";
import { Lean, type LeanAsk, LeanError } from "./lean.ts";
import { reviewForm } from "./review.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { branchOf, built, fixed, move, next, say, start, type Target } from "./work.ts";

// A lane stops once someone else has its issue (issue #180). Git and the store are real, and the ledger is in memory.
// GitHub is a stand-in that keeps the assignees and lists every write; the model is a stand-in that counts its runs.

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
const FILE = "src/posts.ts";
const RULES = "AGENTS.md";
const REF = `refs/cirak/lane/${ISSUE}`;
const DOWN = "GitHub said 502: Bad gateway";
const REPORT = { summary: "done", deviations: [], notes: [] };

const made: Array<string> = [];
beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), "cirak-taken-home-"));
  made.push(home);
  vi.stubEnv("CIRAK_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const commit = (at: string, text: string): string => {
  mkdirSync(dirname(join(at, FILE)), { recursive: true });
  writeFileSync(join(at, FILE), text);
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", "posts");
  return sh(at, "rev-parse", "HEAD");
};

const configOf = (over: Partial<Config> = {}): Config => ({
  ...defaults,
  prefix: "",
  github: "none",
  rounds: 3,
  within: 60,
  install: [],
  checks: [{ name: "ok", run: ["true"] }],
  mutation: { ...defaults.mutation, on: false },
  ...over,
});

type World = { readonly root: string; readonly origin: string; readonly copy: string; readonly sha: string; readonly target: Target };

/** A project with a bare origin, and one commit on top of main, made in an agent's copy and saved on the lane. */
const world = (config: Config = configOf()): World => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-taken-"));
  made.push(dir);
  const origin = join(dir, "r.git");
  const root = join(dir, "r");
  const copy = join(dir, "copy");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  sh(root, "config", "user.email", "t@t");
  sh(root, "config", "user.name", "t");
  sh(root, "config", "commit.gpgsign", "false");
  commit(root, "export const post = () => 0;\n");
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  sh(root, "fetch", "-q", "origin", "+refs/heads/main:refs/cirak/base");
  sh(root, "worktree", "add", "--detach", "--quiet", copy, "main");
  const sha = commit(copy, "export const post = () => 1;\n");
  sh(root, "update-ref", REF, sha);
  return { root, origin, copy, sha, target: { repo, issue: ISSUE, root, config } };
};

const branch = (w: World) => `refs/heads/${branchOf(w.target)}`;
/** The lane's branch on origin; empty when there is none. */
const onOrigin = (w: World) => sh(w.origin, "for-each-ref", "--format=%(objectname)", branch(w));
/** Puts the lane's commit on PR 7's branch. As GitHub does, the PR's own ref follows it. */
const withPr = (w: World): World => {
  sh(w.root, "push", "-q", "origin", `${w.sha}:${branch(w)}`);
  sh(w.origin, "symbolic-ref", `refs/pull/${PR}/head`, branch(w));
  return w;
};

const PASSING = {
  rows: [{ id: "c1", grade: "pass", where: [{ file: FILE, first: 1, last: 1 }], says: "read the changed line", limit: null }],
  findings: [],
  skipped: [],
  gaps: [],
};
const TRIAGED = { answer: "yes", doneWhen: ["posts once"], rule: null, reason: null, duplicateOf: null, question: null, options: [] };

type Write = { readonly name: string; readonly n: number; readonly body: string };
type End = { readonly open: boolean; readonly merged: number | null };

const github = (w: World, assigned: ReadonlyArray<string>) => {
  let assignees = [...assigned];
  let mark = 0;
  const writes: Array<Write> = [];
  const asks: Array<LeanAsk> = [];
  const knobs = {
    end: { open: true, merged: null } as End,
    assigneesFail: false,
    endFails: false,
    comments: [] as ReadonlyArray<unknown>,
    /** Runs after each read of the assignees, which still answers what it read. */
    onRead: () => {},
    /** Runs while the model works. */
    onModel: () => {},
    /** Runs while GitHub's CI is looked at. */
    onCi: () => {},
  };
  const wrote = (name: string, n: number, body = "") => void writes.push({ name, n, body });
  const down = (operation: string) => Effect.fail(new ForgeError({ operation, why: DOWN }));
  const forge = Forge.of({
    login: () => Effect.succeed(ME),
    canonical: (r: Repo) => Effect.succeed(r),
    defaultBranch: () => Effect.succeed("main"),
    issues: () => Effect.succeed([]),
    reviews: () => Effect.succeed([]),
    checkRuns: () => Effect.succeed([]),
    prFor: () => Effect.succeed(null),
    issue: () =>
      Effect.sync(() => ({ title: "Post once", body: "posts once", open: knobs.end.open, url: `https://github.com/o/r/issues/${ISSUE}`, comments: knobs.comments })),
    issueEnd: () => Effect.suspend(() => (knobs.endFails ? down("issueEnd") : Effect.succeed(knobs.end))),
    assignees: () =>
      Effect.suspend(() => {
        if (knobs.assigneesFail) return down("assignees");
        const read = [...assignees];
        knobs.onRead();
        return Effect.succeed(read);
      }),
    assign: (_: Repo, n: number, login: string) =>
      Effect.sync(() => {
        wrote("assign", n, login);
        assignees.push(login);
      }),
    unassign: (_: Repo, n: number, logins: ReadonlyArray<string>) =>
      Effect.sync(() => {
        wrote("unassign", n, logins.join(","));
        assignees = assignees.filter((a) => !logins.includes(a));
      }),
    comment: (_: Repo, n: number, body: string) =>
      Effect.sync(() => {
        wrote("comment", n, body);
        return { url: `https://github.com/o/r/issues/${n}#issuecomment-${writes.length}` };
      }),
    setLabel: (_: Repo, n: number) => Effect.sync(() => wrote("setLabel", n)),
    closeIssue: (_: Repo, n: number) => Effect.sync(() => wrote("closeIssue", n)),
    closePr: (_: Repo, n: number) => Effect.sync(() => wrote("closePr", n)),
    editPr: (_: Repo, n: number) => Effect.sync(() => wrote("editPr", n)),
    openPr: () =>
      Effect.sync(() => {
        wrote("openPr", PR);
        return PR;
      }),
    pr: () =>
      Effect.sync(() => ({ head: onOrigin(w), branch: branchOf(w.target), state: "open", merged: null, url: `https://github.com/o/r/pull/${PR}` })),
    merge: (_: Repo, ready: { readonly pr: number }) =>
      Effect.sync(() => {
        wrote("merge", ready.pr);
        return "c".repeat(40);
      }),
    // A status is on the commit, not on the issue.
    postStatus: () => Effect.void,
    githubChecks: () =>
      Effect.sync(() => {
        knobs.onCi();
        return { complete: true, contexts: [{ kind: "check", name: "hosted", required: true, state: "green" }] };
      }),
  } as unknown as Forge["Service"]);
  const lean = Lean.of({
    run: (ask: LeanAsk) =>
      Effect.suspend(() => {
        asks.push(ask);
        knobs.onModel();
        const form = ask.form === triageForm ? TRIAGED : ask.form === reviewForm ? PASSING : null;
        return form === null
          ? Effect.fail(new LeanError({ kind: "failed", why: "no such model in this test", usd: null, usage: null }))
          : Effect.succeed({ session: "s1", form, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 });
      }),
  } as unknown as Lean["Service"]);
  return {
    forge,
    lean,
    knobs,
    asks,
    writes,
    assign: (now: ReadonlyArray<string>) => void (assignees = [...now]),
    /** Bora becomes the only assignee, on GitHub's page. */
    take: () => {
      assignees = [BORA];
      mark = writes.length;
    },
    /** What was written since Bora took the issue. */
    since: () => writes.slice(mark),
  };
};
type Hub = ReturnType<typeof github>;
type Needs = Store | Forge | Lean;

/** Runs `use` on a fresh ledger whose lane holds `events`. */
const play = <A>(w: World, hub: Hub, events: ReadonlyArray<Event>, use: Effect.Effect<A, unknown, Needs>): Promise<A> => {
  const rules = rulesOf(w.target.config);
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      let kept = yield* store.read(repo, ISSUE, rules);
      for (const event of events) kept = yield* store.append(repo, ISSUE, kept, event, rules);
      return yield* use;
    }).pipe(Effect.provideService(Forge, hub.forge), Effect.provideService(Lean, hub.lean), Effect.provide(layer)) as Effect.Effect<A, unknown>,
  );
};

const read = (w: World) =>
  Effect.gen(function* () {
    return (yield* (yield* Store).read(repo, ISSUE, rulesOf(w.target.config))) as Kept;
  });

/** The line a command was refused with; null when it went on. */
const refusal = (what: Effect.Effect<unknown, unknown, Needs>) =>
  what.pipe(
    Effect.result,
    Effect.map((got) => (got._tag === "Failure" ? String((got.failure as { readonly why?: unknown }).why ?? got.failure) : null)),
  );

const expectNamesBora = (why: string | null, label = ""): string => {
  expect(why, `refused ${label}`).not.toBeNull();
  expect(why!.trim(), `one line ${label}`).not.toMatch(/[\r\n]/);
  expect(why, label).toContain(BORA);
  return why!;
};
const tags = (kept: Kept) => kept.events.map((e) => e._tag);

const toBuild: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once" },
  { _tag: "PlanApproved" },
];
const parked: ReadonlyArray<Event> = [...toBuild, { _tag: "Stuck", reason: "the builder needs a person" }];
const toReview = (sha: string, pr?: number): ReadonlyArray<Event> => [
  ...toBuild,
  { _tag: "Built", summary: "posts once", ...(pr === undefined ? {} : { pr }) },
  { _tag: "ChecksPassed", sha },
];
const toPassed = (sha: string, pr?: number): ReadonlyArray<Event> => [
  ...toReview(sha, pr),
  { _tag: "ReviewPassed", sha, judged: [{ id: "c1", version: 1 }] },
];
const toFix = (sha: string): ReadonlyArray<Event> => [...toBuild, { _tag: "Built", pr: PR }, { _tag: "ChecksFailed", sha, output: "it posts twice" }];
const toRulesOk = (sha: string): ReadonlyArray<Event> => [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once", exam: [{ path: RULES, change: "ask for one post", why: "the owner asked" }] },
  { _tag: "PlanApproved" },
  { _tag: "ExamLanded", pr: PR, sha, files: [RULES] },
  { _tag: "ExamReviewed", sha },
];

describe("a lane whose issue someone else has", { timeout: 60_000 }, () => {
  it("p1: resume on a taken, open issue is refused in one line with who has it, runs no model and keeps no event", async () => {
    const w = world();
    const hub = github(w, [BORA]);
    await play(w, hub, parked, Effect.gen(function* () {
      // A second resume changes nothing either.
      for (const label of ["first", "second"]) {
        const why = expectNamesBora(yield* refusal(say(w.target, "resume")), label);
        expect(why).toMatch(/still open/i);
        const after = yield* read(w);
        expect(after.lane._tag).toBe("Parked");
        expect(after.events).toHaveLength(parked.length);
      }
    }));
    expect(hub.asks).toEqual([]);
    expect(hub.writes).toEqual([]);
  });

  it("p2: every other answer on a taken issue is refused by name and keeps no event", async () => {
    const w = world(configOf({ rounds: 0 }));
    const plan = toBuild.slice(0, 2);
    const stop: ReadonlyArray<Event> = [
      { _tag: "Triaged", doneWhen: ["posts once", "an empty post is fine"] },
      ...toReview(w.sha).slice(1),
      { _tag: "ReviewFailed", sha: w.sha, findings: ["it could post twice"], breaks: [false] },
    ];
    const cases: ReadonlyArray<readonly [string, ReadonlyArray<Event>, Parameters<typeof say>[1]]> = [
      ["approve", plan, "approve"],
      ["approve with a size", plan, { approve: "full" }],
      ["changes", plan, { changes: "post it later" }],
      ["changes back to planning", toRulesOk(w.sha), { changes: "plan it again", replan: true }],
      ["cut at a stop", stop, { cut: "leave it out", drop: ["c2"] }],
      ["cut of a rule change", toRulesOk(w.sha), { cut: "leave it out", drop: [RULES] }],
      ["answer", [{ _tag: "Asked", question: "Once a day?", options: ["yes", "no"] }], { answer: "yes" }],
      ["resume --recheck", parked, "recheck"],
    ];
    for (const [label, events, words] of cases) {
      const hub = github(w, [BORA]);
      const { why, after } = await play(w, hub, events, Effect.gen(function* () {
        return { why: yield* refusal(say(w.target, words)), after: yield* read(w) };
      }));
      expectNamesBora(why, label);
      expect(after.events, label).toHaveLength(events.length);
      expect(hub.writes, label).toEqual([]);
    }
  });

  it("p3: resume on a taken issue that is closed with no merged PR says closed, not open, and gives no take-over command", async () => {
    const w = world();
    const hub = github(w, [BORA]);
    hub.knobs.end = { open: false, merged: null };
    const why = expectNamesBora(await play(w, hub, parked, refusal(say(w.target, "resume"))));
    expect(why).toMatch(/\bclosed\b/i);
    expect(why).not.toMatch(/still open/i);
    expect(why).not.toContain("--take-issue");
  });

  it("p4: resume on a taken issue whose PR is merged says merged and names that PR", async () => {
    const w = world();
    const hub = github(w, [BORA]);
    hub.knobs.end = { open: false, merged: 15 };
    const why = await play(w, hub, parked, refusal(say(w.target, "resume")));
    expect(why).not.toBeNull();
    expect(why).toMatch(/\bmerged\b/i);
    expect(why).toMatch(/\b15\b/);
    expect(why).not.toContain("--take-issue");
  });

  it("p5: next at triage, plan, tests or review of a taken issue runs no model, names who has it and stays at the step", async () => {
    const w = world(configOf({ tests: { ...defaults.tests, run: ["true"] } }));
    const property = { id: "p1", when: "a post is sent", result: "it is posted once", why: "twice confuses", behavior: "new", code: [{ file: FILE, name: "post" }] };
    const planned = { _tag: "Planned", plan: "Post once", properties: [property] } as unknown as Event;
    const cases: ReadonlyArray<readonly [string, ReadonlyArray<Event>]> = [
      ["Triage", []],
      ["Plan", toBuild.slice(0, 1)],
      ["Tests", [toBuild[0]!, planned, { _tag: "PlanApproved" }]],
      ["Review", toReview(w.sha)],
    ];
    for (const [step, events] of cases) {
      const hub = github(w, [BORA]);
      const { before, why, after } = await play(w, hub, events, Effect.gen(function* () {
        return { before: yield* read(w), why: yield* refusal(next(w.target)), after: yield* read(w) };
      }));
      expect(before.lane._tag, "the fixture").toBe(step);
      expectNamesBora(why, step);
      expect(hub.asks, step).toEqual([]);
      expect(after.lane._tag).toBe(step);
      expect(hub.writes, step).toEqual([]);
    }
  });

  it("p6: next at a build or a fix of a taken issue is refused by name and hands out no brief", async () => {
    const w = withPr(world());
    for (const [step, events] of [["Build", toBuild], ["Fix", toFix(w.sha)]] as const) {
      const hub = github(w, [BORA]);
      const { before, why } = await play(w, hub, events, Effect.gen(function* () {
        return { before: yield* read(w), why: yield* refusal(next(w.target)) };
      }));
      expect(before.lane._tag, "the fixture").toBe(step);
      // A refused command answers nothing, so no brief either.
      expectNamesBora(why, step);
    }
  });

  it("p7: a paid step that ends after the take-over keeps its result, starts no later step and writes nothing to GitHub", async () => {
    const w = world();
    const cases: ReadonlyArray<readonly [string, ReadonlyArray<Event>, string]> = [
      ["Triaged", [], "Plan"],
      ["ReviewPassed", toReview(w.sha), "Publish"],
    ];
    for (const [result, events, step] of cases) {
      const hub = github(w, [ME]);
      hub.knobs.onModel = hub.take;
      const after = await play(w, hub, events, Effect.gen(function* () {
        yield* refusal(next(w.target));
        return yield* read(w);
      }));
      expect(tags(after).slice(events.length)).toEqual([result]);
      expect(after.lane._tag).toBe(step);
      expect(hub.asks, result).toHaveLength(1);
      expect(hub.since(), result).toEqual([]);
      expect(onOrigin(w), result).toBe("");
    }
  });

  it("p8: a build that finishes after the take-over is saved on this machine and in the history, with nothing on GitHub", async () => {
    const w = world();
    const sha = commit(w.copy, "export const post = () => 2;\n");
    const hub = github(w, [ME]);
    hub.take();
    const after = await play(w, hub, toBuild, Effect.gen(function* () {
      yield* refusal(built(w.target, w.copy, REPORT));
      return yield* read(w);
    }));
    expect(sh(w.root, "rev-parse", REF)).toBe(sha);
    expect(tags(after).slice(toBuild.length)).toEqual(["Built"]);
    expect(hub.writes).toEqual([]);
    expect(onOrigin(w)).toBe("");
  });

  it("p9: a take-over after publishing began and before the push leaves no branch, no PR and no stop event", async () => {
    const config = configOf({ ship: { ...defaults.ship, ask: true } });
    // An untouched run first: it publishes, and tells how often the assignee is read before the push.
    const free = world(config);
    const calm = github(free, [ME]);
    let reads = 0;
    calm.knobs.onRead = () => {
      if (onOrigin(free) === "") reads++;
    };
    await play(free, calm, toPassed(free.sha), next(free.target));
    expect(onOrigin(free), "the untouched run publishes").toBe(free.sha);
    expect(reads, "read before the step, and again before the push").toBeGreaterThanOrEqual(2);

    // Then Bora takes it just after the read before the last one.
    const w = world(config);
    const hub = github(w, [ME]);
    const events = toPassed(w.sha);
    let n = 0;
    hub.knobs.onRead = () => {
      if (++n === reads - 1) hub.take();
    };
    const { why, after } = await play(w, hub, events, Effect.gen(function* () {
      return { why: yield* refusal(next(w.target)), after: yield* read(w) };
    }));
    expectNamesBora(why);
    expect(onOrigin(w)).toBe("");
    expect(hub.since()).toEqual([]);
    expect(after.lane._tag).toBe("Publish");
    expect(after.events).toHaveLength(events.length);
  });

  it("p10: a take-over while the merge step looks at CI merges nothing, for the work's PR and for the rule changes' PR", async () => {
    const w = withPr(world(configOf({ github: "every" })));
    for (const [step, events] of [
      ["Ship", toPassed(w.sha, PR)],
      ["ExamMerge", [...toRulesOk(w.sha), { _tag: "ExamApproved" }]],
    ] as ReadonlyArray<readonly [string, ReadonlyArray<Event>]>) {
      const hub = github(w, [ME]);
      let looked = false;
      hub.knobs.onCi = () => {
        looked = true;
        hub.take();
      };
      const { why, after } = await play(w, hub, events, Effect.gen(function* () {
        return { why: yield* refusal(next(w.target)), after: yield* read(w) };
      }));
      expect(looked, `${step} looked at CI`).toBe(true);
      // Neither a merge nor a close, nor a comment or label.
      expect(hub.since(), step).toEqual([]);
      expect(after.lane._tag).toBe(step);
      expect(after.events, step).toHaveLength(events.length);
      expectNamesBora(why, step);
    }
  });

  it("p11: a fix reported on a taken issue is refused by name, not pushed, and stays in the fixer's copy", async () => {
    const w = withPr(world());
    const fix = commit(w.copy, "export const post = () => 2;\n");
    const hub = github(w, [BORA]);
    const why = await play(w, hub, toFix(w.sha), refusal(fixed(w.target, w.copy, REPORT)));
    expectNamesBora(why);
    expect(onOrigin(w)).toBe(w.sha);
    expect(sh(w.copy, "rev-parse", "HEAD")).toBe(fix);
    expect(hub.writes).toEqual([]);
  });

  it("p12: the only assignee, in any letter case, resumes to the step the lane parked from, and next runs it", async () => {
    const w = world();
    for (const login of [ME, ME.toUpperCase()]) {
      const hub = github(w, [login]);
      await play(w, hub, parked, Effect.gen(function* () {
        yield* say(w.target, "resume");
        expect((yield* read(w)).lane._tag, login).toBe("Build");
        expect(yield* next(w.target), login).toMatchObject({ mover: "agent", step: "Build" });
      }));
    }
  });

  it("p13: with nobody assigned, or someone beside the lane's person, resume goes back to the step it parked from", async () => {
    const w = world();
    for (const assigned of [[], [ME, BORA], [BORA, ME]]) {
      const hub = github(w, assigned);
      const after = await play(w, hub, parked, say(w.target, "resume").pipe(Effect.andThen(read(w))));
      expect(after.lane._tag, assigned.join(" + ")).toBe("Build");
    }
  });

  it("p14: another person's comment that says they are doing it does not stop the lane", async () => {
    const w = world();
    const hub = github(w, [ME]);
    hub.knobs.comments = [{ login: BORA, association: "MEMBER", at: "2026-01-01T00:00:00Z", body: "I am doing this one" }];
    const after = await play(w, hub, parked, say(w.target, "resume").pipe(Effect.andThen(read(w))));
    expect(after.lane._tag).toBe("Build");
  });

  it("p15: while GitHub cannot say who is assigned, resume and next are refused with its reason, and go on once it answers", async () => {
    const w = world();
    const resumed = github(w, [ME]);
    resumed.knobs.assigneesFail = true;
    await play(w, resumed, parked, Effect.gen(function* () {
      expect(yield* refusal(say(w.target, "resume"))).toContain(DOWN);
      const held = yield* read(w);
      expect(held.lane._tag).toBe("Parked");
      expect(held.events).toHaveLength(parked.length);
      resumed.knobs.assigneesFail = false;
      expect(yield* refusal(say(w.target, "resume"))).toBeNull();
      expect((yield* read(w)).lane._tag).toBe("Build");
    }));

    const ran = github(w, [ME]);
    ran.knobs.assigneesFail = true;
    await play(w, ran, [], Effect.gen(function* () {
      expect(yield* refusal(next(w.target))).toContain(DOWN);
      expect(ran.asks).toEqual([]);
      const held = yield* read(w);
      expect(held.lane._tag).toBe("Triage");
      expect(held.events).toEqual([]);
      ran.knobs.assigneesFail = false;
      expect(yield* refusal(next(w.target))).toBeNull();
      expect(tags(yield* read(w))).toContain("Triaged");
    }));
  });

  /** Parks a lane by one event, and answers what was written. */
  const park = async (w: World, assigned: ReadonlyArray<string>, events: ReadonlyArray<Event>, event: Event, fails = false) => {
    const hub = github(w, assigned);
    hub.knobs.assigneesFail = fails;
    const after = await play(w, hub, events, Effect.gen(function* () {
      return yield* move(w.target, yield* read(w), event);
    }));
    expect(after.lane._tag, "the fixture").toBe("Parked");
    const on = (n: number) => hub.writes.filter((c) => c.name === "comment" && c.n === n).map((c) => c.body);
    return { issue: on(ISSUE), pr: on(PR) };
  };
  const STUCK: Event = { _tag: "Stuck", reason: "the builder needs a person" };

  it("p16: a plain stop posts nothing, and a failed review that parks the lane posts no take-over command", async () => {
    const w = world(configOf({ rounds: 0 }));
    const failed: Event = { _tag: "ReviewFailed", sha: w.sha, findings: ["it could post twice"], breaks: [false] };
    for (const assigned of [[ME], [ME, CEM]]) {
      const stuck = await park(w, assigned, toBuild, STUCK);
      const reviewed = await park(w, assigned, toReview(w.sha, PR), failed);
      expect(stuck).toEqual({ issue: [], pr: [] });
      expect(reviewed.pr, "the full review is on the PR").toHaveLength(1);
      expect(reviewed.issue, "its line is on the issue").toHaveLength(1);
      expect([...reviewed.pr, ...reviewed.issue].join("\n")).not.toContain("cirak operator");
    }
  });

  it("p17: with nobody assigned, or an unreadable list, a parked lane's result is posted with no take-over command", async () => {
    const w = world(configOf({ rounds: 0 }));
    const failed: Event = { _tag: "ReviewFailed", sha: w.sha, findings: ["it could post twice"], breaks: [false] };
    for (const fails of [false, true]) {
      const { issue, pr } = await park(w, fails ? [ME] : [], toReview(w.sha, PR), failed, fails);
      expect(pr, `unreadable: ${fails}`).toHaveLength(1);
      expect(issue, `unreadable: ${fails}`).toHaveLength(1);
      expect([...pr, ...issue].join("\n"), `unreadable: ${fails}`).not.toContain("cirak operator");
    }
  });

  it("p18: closing the lane of a taken issue ends it here only, and it can be started again later", async () => {
    for (const keepIssue of [false, true]) {
      const w = world();
      const label = `keepIssue: ${keepIssue}`;
      const hub = github(w, [BORA]);
      await play(w, hub, parked, Effect.gen(function* () {
        expect(yield* refusal(say(w.target, { close: "Bora has it", keepIssue })), label).toBeNull();
        expect((yield* read(w)).lane._tag, label).toBe("Closed");
        expect(hub.writes, label).toEqual([]);
        // Later the issue is Ada's again.
        hub.assign([ME]);
        expect(yield* refusal(start(w.target, "new-operator", { operator: false, issue: null })), label).toBeNull();
        expect((yield* read(w)).lane._tag, label).toBe("Triage");
      }));
    }
  });

  it("p20: when the issue's state cannot be read, resume is still refused by name and says so", async () => {
    const w = world();
    const hub = github(w, [BORA]);
    hub.knobs.endFails = true;
    const { why, after } = await play(w, hub, parked, Effect.gen(function* () {
      return { why: yield* refusal(say(w.target, "resume")), after: yield* read(w) };
    }));
    expect(expectNamesBora(why)).toMatch(/(could not|couldn't|cannot|can't) (be )?read|unreadable/i);
    expect(why).not.toMatch(/still open/i);
    expect(after.events).toHaveLength(parked.length);
  });

  it("owner's rule: a close that cannot read who is assigned is refused with GitHub's reason and changes nothing", async () => {
    const w = world();
    for (const keepIssue of [false, true]) {
      const hub = github(w, [ME]);
      hub.knobs.assigneesFail = true;
      const { why, after } = await play(w, hub, parked, Effect.gen(function* () {
        return { why: yield* refusal(say(w.target, { close: "not now", keepIssue })), after: yield* read(w) };
      }));
      expect(why, `keepIssue: ${keepIssue}`).toContain(DOWN);
      expect(after.lane._tag).toBe("Parked");
      expect(after.events).toHaveLength(parked.length);
      expect(hub.writes).toEqual([]);
    }
  });
});
