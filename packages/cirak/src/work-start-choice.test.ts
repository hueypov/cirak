import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, ForgeError, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean, type LeanAsk, LeanError } from "./lean.ts";
import { Store, testLayer } from "./store.ts";
import { built, next, say, start, type Target, who } from "./work.ts";

// The choice at the start of a new lane, and a fresh lane's own branch (issue #181). Git is real, with a bare origin.
// GitHub is a stand-in that reads its branches from that origin. The model is a stand-in, and the ledger is in memory.

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 8;
const ADA = "ada-first";
const BORA = "bora-second";
const OLD = "ada/cirak-8";
const OLD_PR = 7;

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-choice-"));
  vi.stubEnv("CIRAK_HOME", join(dir, "cirak-home"));
  vi.stubEnv("HOME", join(dir, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const commit = (at: string, file: string, message = file): string => {
  writeFileSync(join(at, file), `export const text = "${message}";`);
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", message);
  return sh(at, "rev-parse", "HEAD");
};

const identify = (at: string) => {
  sh(at, "config", "user.email", "t@t");
  sh(at, "config", "user.name", "t");
  sh(at, "config", "commit.gpgsign", "false");
};

/** An origin with main, Ada's clone and Bora's clone. */
const world = () => {
  const origin = join(dir, "origin.git");
  const ada = join(dir, "ada");
  const root = join(dir, "bora");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", ada]);
  identify(ada);
  commit(ada, "main.ts");
  sh(ada, "remote", "add", "origin", origin);
  sh(ada, "push", "-q", "origin", "main");
  execFileSync("git", ["clone", "-q", origin, root]);
  identify(root);
  const config: Config = {
    ...defaults,
    prefix: "",
    github: "none",
    install: [],
    rounds: 3,
    checks: [{ name: "ok", run: ["true"] }],
    // The lane waits for a yes once its PR is open, so no test here merges.
    ship: { ...defaults.ship, ask: true },
    mutation: { ...defaults.mutation, on: false },
  };
  const target: Target = { repo, issue: ISSUE, root, config };
  return {
    origin,
    root,
    target,
    /** Puts a branch with one commit of its own on origin. Answers that commit. */
    branch: (name: string): string => {
      sh(ada, "checkout", "-q", "--detach", "main");
      const sha = commit(ada, "old.ts", `work on ${name}`);
      sh(ada, "push", "-q", "origin", `HEAD:refs/heads/${name}`);
      return sha;
    },
    at: (name: string): string => sh(origin, "for-each-ref", "--format=%(objectname)", `refs/heads/${name}`),
  };
};
type World = ReturnType<typeof world>;
type Pr = { readonly branch: string; readonly body: string; readonly open: boolean };

/** GitHub, as Bora sees it. It keeps the assignees and PRs, and lists every write. */
const github = (w: World, assigned: ReadonlyArray<string>, more: object = {}) => {
  let assignees = [...assigned];
  const writes: Array<string> = [];
  const prs = new Map<number, Pr>();
  const put = (n: number, pr: Pr) => {
    prs.set(n, pr);
    sh(w.origin, "symbolic-ref", `refs/pull/${n}/head`, `refs/heads/${pr.branch}`);
  };
  const wrote = (what: string, does: () => void = () => {}) =>
    Effect.sync(() => {
      writes.push(what);
      does();
    });
  const forge = Forge.of({
    login: () => Effect.succeed(BORA),
    canonical: (r: Repo) => Effect.succeed(r),
    defaultBranch: () => Effect.succeed("main"),
    issue: () => Effect.succeed({ title: "Drafts", body: "Keep drafts", open: true, url: "https://github.com/o/r/issues/8", comments: [] }),
    issues: () => Effect.succeed([]),
    openIssues: () => Effect.succeed([{ number: ISSUE, title: "Drafts", labels: ["cirak:build"], assignees, changed: "2026-12-31T10:00:00Z" }]),
    branches: () =>
      Effect.sync(() =>
        sh(w.origin, "for-each-ref", "--format=%(refname:strip=2) %(objectname)", "refs/heads")
          .split(String.fromCharCode(10))
          .map((line) => ({ name: line.split(" ")[0]!, sha: line.split(" ")[1]! })),
      ),
    isPublic: () => Effect.succeed(false),
    assignees: () => Effect.sync(() => [...assignees]),
    assign: (_: Repo, __: number, login: string) => wrote("assign", () => void (assignees = [...new Set([...assignees, login])])),
    unassign: (_: Repo, __: number, logins: ReadonlyArray<string>) =>
      wrote("unassign", () => void (assignees = assignees.filter((a) => !logins.includes(a)))),
    comment: () => wrote("comment").pipe(Effect.as({ url: "https://github.com/o/r/issues/8#issuecomment-1" })),
    setLabel: () => wrote("label"),
    closeIssue: () => wrote("closeIssue"),
    openPrs: () =>
      Effect.sync(() => [...prs].filter(([, pr]) => pr.open).map(([number, pr]) => ({ number, url: `https://github.com/o/r/pull/${number}`, branch: pr.branch, own: true }))),
    prFor: (_: Repo, head: string) => Effect.sync(() => [...prs].find(([, pr]) => pr.open && pr.branch === head)?.[0] ?? null),
    openPr: (_: Repo, pr: { readonly head: string; readonly body: string }) =>
      Effect.sync(() => {
        const n = 20 + prs.size;
        put(n, { branch: pr.head, body: pr.body, open: true });
        return n;
      }),
    editPr: (_: Repo, n: number, body: string) => Effect.sync(() => void prs.set(n, { ...prs.get(n)!, body })),
    closePr: (_: Repo, n: number) => Effect.sync(() => void prs.set(n, { ...prs.get(n)!, open: false })),
    pr: (_: Repo, n: number) =>
      Effect.sync(() => {
        const pr = prs.get(n)!;
        return { url: `https://github.com/o/r/pull/${n}`, head: w.at(pr.branch), branch: pr.branch, state: pr.open ? "open" : "closed", merged: null };
      }),
    reviews: () => Effect.succeed([]),
    checkRuns: () => Effect.succeed([]),
    ...more,
  } as unknown as Forge["Service"]);
  return { forge, prs, put, writes, assignees: () => assignees };
};
type Hub = ReturnType<typeof github>;

const RULE_FILE = "lint-rules.ts";
const PASSING = {
  rows: [{ id: "c1", grade: "pass", where: [{ file: "built.ts", first: 1, last: 1 }], says: "read the changed line", limit: null }],
  findings: [],
  skipped: [],
  gaps: [],
};

/** A model that passes every review and writes the rule change. It has no other form to give. */
const model = (prompts: Array<string>) =>
  Lean.of({
    run: (ask: LeanAsk) => {
      prompts.push(ask.prompt);
      const wants = JSON.stringify(ask.form);
      const form = wants.includes('"rows"') ? PASSING : wants.includes('"files"') ? { stuck: null, files: [{ path: RULE_FILE, text: "export const rule = 1;" }] } : null;
      return form === null
        ? Effect.fail(new LeanError({ kind: "failed", why: "this fake model has no such form", usd: null, usage: null }))
        : Effect.succeed({ session: "s1", form, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 });
    },
  } as unknown as Lean["Service"]);

const onMachine = <A>(hub: Hub, use: Effect.Effect<A, unknown, Store | Forge | Lean>, prompts: Array<string> = []): Promise<A> =>
  Effect.runPromise(
    use.pipe(
      Effect.provideService(Forge, hub.forge),
      Effect.provideService(Lean, model(prompts)),
      Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
    ) as Effect.Effect<A, unknown>,
  );

const readLane = (t: Target) => Effect.flatMap(Store, (store) => store.read(repo, ISSUE, rulesOf(t.config)));
const keep = (t: Target, events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    for (const event of events) yield* store.append(repo, ISSUE, yield* readLane(t), event, rulesOf(t.config));
  });
const toBuild: ReadonlyArray<Event> = [{ _tag: "Triaged", doneWhen: ["drafts are kept"] }, { _tag: "Planned", plan: "Keep drafts" }, { _tag: "PlanApproved" }];

/** The refusal's line, or null when the start went through. */
const refusalOf = (t: Target, take: Parameters<typeof start>[2]) =>
  start(t, "bora-operator", take).pipe(
    Effect.result,
    Effect.map((got) => (got._tag === "Failure" ? got.failure.why : null)),
  );
const TAKE = { operator: false, issue: [ADA] };
const FRESH = { ...TAKE, work: "fresh" } as const;

describe("the choice at the start of a new lane", { timeout: 60_000 }, () => {
  it("p1: a take-over with a branch and an open PR is refused with both commands, before anything is written or run", async () => {
    const w = world();
    w.branch(OLD);
    const hub = github(w, [ADA]);
    hub.put(OLD_PR, { branch: OLD, body: "Ada's text", open: true });
    const prompts: Array<string> = [];
    const { why, events } = await onMachine(
      hub,
      Effect.gen(function* () {
        const why = yield* refusalOf(w.target, { operator: true, issue: [ADA] });
        return { why, events: (yield* readLane(w.target)).events };
      }),
      prompts,
    );
    expect(why, "the start is refused").not.toBeNull();
    expect(why).toContain(OLD);
    expect(why).toContain(`#${OLD_PR}`);
    expect(why).toContain(`--continue ${OLD}`);
    expect(why).toContain("--fresh");
    // Both commands still take the issue and the lock.
    expect(why!.split("cirak operator").length - 1).toBeGreaterThanOrEqual(2);
    expect(why!.split(`--take-issue ${ADA}`).length - 1).toBeGreaterThanOrEqual(2);
    expect(why!.split("--take-over").length - 1).toBeGreaterThanOrEqual(2);
    expect(why!.trim().split(String.fromCharCode(10))).toHaveLength(1);
    expect(hub.assignees()).toEqual([ADA]);
    expect(hub.writes).toEqual([]);
    expect(events).toEqual([]);
    expect(prompts).toEqual([]);
  });

  it("p2: a restart of a kept issue whose old branch is on GitHub is refused with the choice, and the lane stays closed", async () => {
    const w = world();
    w.branch("cirak-8");
    const { why, lane } = await onMachine(
      github(w, [BORA]),
      Effect.gen(function* () {
        yield* keep(w.target, toBuild);
        yield* say(w.target, { close: "wrong approach", keepIssue: true });
        const why = yield* refusalOf(w.target, { operator: false, issue: null });
        return { why, lane: (yield* readLane(w.target)).lane._tag };
      }),
    );
    expect(why, "the start is refused").not.toBeNull();
    expect(why).toContain("--continue cirak-8");
    expect(why).toContain("--fresh");
    expect(lane).toBe("Closed");
  });

  /** A take-over with these branches on GitHub and no choice made. */
  const takeWith = async (...branches: ReadonlyArray<string>) => {
    const w = world();
    for (const name of branches) w.branch(name);
    const hub = github(w, [ADA]);
    const got = await onMachine(
      hub,
      Effect.gen(function* () {
        const why = yield* refusalOf(w.target, TAKE);
        return { why, lane: (yield* readLane(w.target)).lane._tag };
      }),
    );
    return { ...got, assignees: hub.assignees() };
  };

  it("p3: a take-over with no branch on GitHub asks nothing and starts at triage", async () => {
    expect(await takeWith()).toEqual({ why: null, lane: "Triage", assignees: [BORA] });
  });

  it("p4: another issue's branch with a similar number, or only rule changes, asks nothing and starts at triage", async () => {
    expect(await takeWith("cirak-80", "ada/cirak-80", "cirak-18", "ada/cirak-8-rules")).toEqual({ why: null, lane: "Triage", assignees: [BORA] });
  });

  it("p5: a start is refused with GitHub's reason when the branches cannot be listed, and the assignees stay", async () => {
    const reason = "the branch list is rate limited";
    const hub = github(world(), [ADA], { branches: () => Effect.fail(new ForgeError({ operation: "branches", why: reason })) });
    const w: Target = { repo, issue: ISSUE, root: join(dir, "bora"), config: defaults };
    const why = await onMachine(hub, refusalOf(w, TAKE));
    expect(why).toContain(reason);
    expect(hub.assignees()).toEqual([ADA]);
  });
});

describe("a fresh lane beside an old one", { timeout: 60_000 }, () => {
  it("p6: it opens its own PR from a branch that ends in -2, and the old branch and PR are unchanged", async () => {
    const w = world();
    const old = w.branch(OLD);
    const oldPr: Pr = { branch: OLD, body: "Ada's text", open: true };
    const hub = github(w, [ADA]);
    hub.put(OLD_PR, oldPr);
    const { lane } = await onMachine(
      hub,
      Effect.gen(function* () {
        yield* start(w.target, "bora-operator", FRESH);
        yield* keep(w.target, toBuild);
        const copy = join(dir, "copy");
        sh(w.root, "worktree", "add", "-q", "--detach", copy, "origin/main");
        commit(copy, "built.ts");
        yield* built(w.target, copy, { summary: "Kept drafts", deviations: [], notes: [], disputes: [] } as unknown as Parameters<typeof built>[2]);
        // What it answers is not this test's question: the lane and GitHub are read below.
        yield* Effect.exit(next(w.target));
        return yield* readLane(w.target);
      }),
    );
    const opened = [...hub.prs].filter(([n]) => n !== OLD_PR);
    expect(opened, JSON.stringify(lane)).toHaveLength(1);
    const [number, pr] = opened[0]!;
    expect(pr.branch).toMatch(/cirak-8-2$/);
    expect(w.at(pr.branch)).not.toBe("");
    expect(lane).toMatchObject({ pr: number });
    expect(w.at(OLD)).toBe(old);
    expect(hub.prs.get(OLD_PR)).toEqual(oldPr);
  });

  it("p7: when -2 is taken under another person's prefix, the new lane's branch ends in -3", async () => {
    const w = world();
    w.branch(OLD);
    w.branch("cem/cirak-8-2");
    const events = await onMachine(
      github(w, [ADA]),
      Effect.gen(function* () {
        yield* start(w.target, "bora-operator", FRESH);
        return (yield* readLane(w.target)).events;
      }),
    );
    const started = events.find((e) => e._tag === "Started");
    expect(started).toBeDefined();
    expect(started).toMatchObject({ branch: expect.stringMatching(/cirak-8-3$/) });
  });

  it("p8: its rule changes get their own branch and PR, and the old rule-change branch is unchanged", async () => {
    const w = world();
    w.branch("cirak-8");
    const oldRules = w.branch("cirak-8-rules");
    const oldPr: Pr = { branch: "cirak-8-rules", body: "Ada's rules", open: true };
    const hub = github(w, [ADA]);
    hub.put(OLD_PR, oldPr);
    const { lane } = await onMachine(
      hub,
      Effect.gen(function* () {
        yield* start(w.target, "bora-operator", FRESH);
        yield* keep(w.target, [
          { _tag: "Triaged", doneWhen: ["drafts are kept"] },
          { _tag: "Planned", plan: "Keep drafts", exam: [{ path: RULE_FILE, change: "add a rule", why: "drafts need it" }] },
          { _tag: "PlanApproved" },
        ]);
        yield* Effect.exit(next(w.target));
        return yield* readLane(w.target);
      }),
    );
    expect(w.at("cirak-8-rules")).toBe(oldRules);
    expect(hub.prs.get(OLD_PR)).toEqual(oldPr);
    const opened = [...hub.prs].filter(([n]) => n !== OLD_PR).map(([, pr]) => pr);
    expect(opened, JSON.stringify(lane)).toHaveLength(1);
    expect(["cirak-8", "cirak-8-rules"]).not.toContain(opened[0]!.branch);
    expect(sh(w.origin, "ls-tree", "--name-only", opened[0]!.branch)).toContain(RULE_FILE);
  });

  it("p9: cirak who shows the fresh lane's PR when the first lane's is open too", async () => {
    const w = world();
    w.branch("cirak-8");
    w.branch("cirak-8-2");
    const hub = github(w, [BORA]);
    hub.put(OLD_PR, { branch: "cirak-8", body: "", open: true });
    hub.put(12, { branch: "cirak-8-2", body: "", open: true });
    const rows = await onMachine(hub, who(repo));
    expect(rows.map((row) => row.pr?.number)).toEqual([12]);
  });
});
