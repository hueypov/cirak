import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean, type LeanAsk, LeanError } from "./lean.ts";
import { layer as storeLayer, Store, testLayer } from "./store.ts";
import { built, next, start, type Target } from "./work.ts";

// A lane that continues from a teammate's branch (issue #181). Git is real, with a bare origin. GitHub is a stand-in that
// reads its branches from that origin, and the model is a stand-in. Ada's prefix is not Bora's, so the branch's name must
// come from the choice.

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 8;
const ADA = "ada-first";
const BORA = "bora-second";
const BRANCH = "ada/cirak-8";
const PR = 7;
const BIN = fileURLToPath(new URL("./bin.ts", import.meta.url));

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-continue-"));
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

/** An origin whose main moved on after Ada's branch of two commits, and Bora's clone. */
const world = (name = "w") => {
  const base = join(dir, name);
  mkdirSync(join(base, "github.com", "acme"), { recursive: true });
  const origin = join(base, "github.com", "acme", "web.git");
  const ada = join(base, "ada");
  const root = join(base, "bora");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", ada]);
  identify(ada);
  commit(ada, "main.ts");
  sh(ada, "remote", "add", "origin", origin);
  sh(ada, "push", "-q", "origin", "main");
  sh(ada, "checkout", "-q", "--detach");
  commit(ada, "drafts.ts", "Add the draft screen");
  const old = commit(ada, "disk.ts", "Keep drafts on disk");
  sh(ada, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
  sh(ada, "checkout", "-q", "main");
  commit(ada, "moved.ts", "main moved on");
  sh(ada, "push", "-q", "origin", "main");
  execFileSync("git", ["clone", "-q", origin, root]);
  identify(root);
  const config: Config = {
    ...defaults,
    prefix: "",
    github: "none",
    install: [],
    rounds: 3,
    checks: [{ name: "ok", run: ["sh", "-c", "! test -f broken.ts"] }],
    // The lane waits for a yes once its PR is open, so a passing lane does not merge here.
    ship: { ...defaults.ship, ask: true },
    mutation: { ...defaults.mutation, on: false },
  };
  const target: Target = { repo, issue: ISSUE, root, config };
  return {
    base,
    origin,
    ada,
    root,
    old,
    target,
    at: (branch: string): string => sh(origin, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`),
    /** Bora's copy at Ada's last commit, with `files` committed on top. */
    copyWith: (merge: boolean, ...files: ReadonlyArray<string>): string => {
      const copy = join(base, "copy");
      sh(root, "fetch", "-q", "origin");
      sh(root, "worktree", "add", "-q", "--detach", copy, old);
      if (merge) sh(copy, "merge", "-q", "--no-edit", "origin/main");
      for (const file of files) commit(copy, file);
      return copy;
    },
  };
};
type World = ReturnType<typeof world>;

/** GitHub, as Bora sees it. The issue is Ada's. */
const github = (w: World, withPr = true) => {
  let assignees = [ADA];
  const writes: Array<string> = [];
  const merges: Array<number> = [];
  const prs = new Map<number, { readonly branch: string; readonly body: string }>();
  const put = (n: number, branch: string, body: string) => {
    prs.set(n, { branch, body });
    sh(w.origin, "symbolic-ref", `refs/pull/${n}/head`, `refs/heads/${branch}`);
  };
  if (withPr) put(PR, BRANCH, "Ada's text");
  const wrote = (what: string, does: () => void = () => {}) =>
    Effect.sync(() => {
      writes.push(what);
      does();
    });
  const forge = Forge.of({
    login: () => Effect.succeed(BORA),
    canonical: (r: Repo) => Effect.succeed(r),
    defaultBranch: () => Effect.succeed("main"),
    issue: () => Effect.succeed({ title: "Posts", body: "Posts work", open: true, url: "https://github.com/acme/web/issues/8", comments: [] }),
    issues: () => Effect.succeed([]),
    openIssues: () => Effect.succeed([]),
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
    comment: () => wrote("comment").pipe(Effect.as({ url: "https://github.com/acme/web/issues/8#issuecomment-1" })),
    setLabel: () => wrote("label"),
    closeIssue: () => wrote("closeIssue"),
    openPrs: () => Effect.sync(() => [...prs].map(([number, pr]) => ({ number, url: `https://github.com/acme/web/pull/${number}`, branch: pr.branch, own: true }))),
    prFor: (_: Repo, head: string) => Effect.sync(() => [...prs].find(([, pr]) => pr.branch === head)?.[0] ?? null),
    openPr: (_: Repo, pr: { readonly head: string; readonly body: string }) =>
      Effect.sync(() => {
        const n = 20 + prs.size;
        put(n, pr.head, pr.body);
        return n;
      }),
    editPr: (_: Repo, n: number, body: string) => Effect.sync(() => void prs.set(n, { ...prs.get(n)!, body })),
    pr: (_: Repo, n: number) =>
      Effect.sync(() => {
        const { branch } = prs.get(n)!;
        return { url: `https://github.com/acme/web/pull/${n}`, head: w.at(branch), branch, state: "open", merged: null };
      }),
    merge: (_: Repo, ready: { readonly pr: number }) =>
      Effect.sync(() => {
        merges.push(ready.pr);
        return "c".repeat(40);
      }),
    reviews: () => Effect.succeed([]),
    checkRuns: () => Effect.succeed([]),
  } as unknown as Forge["Service"]);
  return { forge, prs, writes, merges, assignees: () => assignees };
};
type Hub = ReturnType<typeof github>;

const PASSING = {
  rows: [{ id: "c1", grade: "pass", where: [{ file: "built.ts", first: 1, last: 1 }], says: "read the changed line", limit: null }],
  findings: [],
  skipped: [],
  gaps: [],
};

/** A model that keeps each prompt and passes every review. It has no other form to give. */
const model = (prompts: Array<string>) =>
  Lean.of({
    run: (ask: LeanAsk) => {
      prompts.push(ask.prompt);
      return JSON.stringify(ask.form).includes('"rows"')
        ? Effect.succeed({ session: "s1", form: PASSING, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 })
        : Effect.fail(new LeanError({ kind: "failed", why: "this fake model has no such form", usd: null, usage: null }));
    },
  } as unknown as Lean["Service"]);

const quiet = Logger.layer([Logger.make(() => {})]);
const provided = <A>(hub: Hub, use: Effect.Effect<A, unknown, Store | Forge | Lean>, prompts: Array<string> = []) =>
  use.pipe(Effect.provideService(Forge, hub.forge), Effect.provideService(Lean, model(prompts)));
const onMachine = <A>(hub: Hub, use: Effect.Effect<A, unknown, Store | Forge | Lean>, prompts: Array<string> = []): Promise<A> =>
  Effect.runPromise(
    provided(hub, use, prompts).pipe(Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), quiet))) as Effect.Effect<A, unknown>,
  );

const readLane = (t: Target) => Effect.flatMap(Store, (store) => store.read(repo, ISSUE, rulesOf(t.config)));
const keep = (t: Target, events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    for (const event of events) yield* store.append(repo, ISSUE, yield* readLane(t), event, rulesOf(t.config));
  });
const triaged: Event = { _tag: "Triaged", doneWhen: ["posts work"] };
const toBuild: ReadonlyArray<Event> = [triaged, { _tag: "Planned", plan: "Finish the posts" }, { _tag: "PlanApproved" }];
const REPORT = { summary: "Finished the posts", deviations: [], notes: [], disputes: [] } as unknown as Parameters<typeof built>[2];

const take = (branch: string) => ({ operator: false, issue: [ADA], work: { continue: branch } });
const begin = (t: Target) => start(t, "bora-operator", take(BRANCH));

/** Bora continues, a builder merges main and commits `file`, `meanwhile` happens, then code runs as far as it can. */
const carryOn = (w: World, hub: Hub, file = "built.ts", meanwhile: () => void = () => {}) =>
  onMachine(
    hub,
    Effect.gen(function* () {
      yield* begin(w.target);
      yield* keep(w.target, toBuild);
      yield* built(w.target, w.copyWith(true, file), REPORT);
      meanwhile();
      // What it answers is not the question here: the lane and GitHub are read after it.
      yield* Effect.exit(next(w.target));
      return yield* readLane(w.target);
    }),
  );

/** The case holds: the lane is one that continues from Ada's last commit. */
const expectContinued = (events: ReadonlyArray<Event>, w: World, pr: number | null) =>
  expect(events.find((e) => e._tag === "Started")).toMatchObject({ branch: BRANCH, from: { sha: w.old, pr } });

const isOnTop = (w: World, older: string, branch: string): boolean => sh(w.origin, "merge-base", older, `refs/heads/${branch}`) === older;

describe("a lane that continues from an existing branch", { timeout: 120_000 }, () => {
  it("p10: triage and the planner are both sent the branch's name, its commit messages and the files it changes", async () => {
    for (const [step, before] of [["triage", []], ["plan", [triaged]]] as const) {
      const w = world(step);
      const prompts: Array<string> = [];
      await onMachine(
        github(w),
        Effect.gen(function* () {
          yield* begin(w.target);
          yield* keep(w.target, before);
          yield* Effect.exit(next(w.target));
        }),
        prompts,
      );
      expect(prompts.length, step).toBeGreaterThan(0);
      for (const part of [BRANCH, "Add the draft screen", "Keep drafts on disk", "drafts.ts", "disk.ts"]) expect(prompts[0], `${step}: ${part}`).toContain(part);
    }
  });

  it("p11: once its plan is approved it goes to the first build, with no test writer run", async () => {
    const w = world();
    const t: Target = { ...w.target, config: { ...w.target.config, tests: { ...defaults.tests, run: ["true"] } } };
    const prompts: Array<string> = [];
    const { lane } = await onMachine(
      github(w),
      Effect.gen(function* () {
        yield* begin(t);
        yield* keep(t, [
          triaged,
          {
            _tag: "Planned",
            plan: "Finish the posts",
            properties: [{ id: "p1", when: "a post is made", result: "it is posted once", why: "else it posts twice", behavior: "new", code: [] }],
          },
          { _tag: "PlanApproved" },
        ]);
        yield* Effect.exit(next(t));
        return yield* readLane(t);
      }),
      prompts,
    );
    expect(lane).toMatchObject({ _tag: "Build", task: 0 });
    expect(prompts).toEqual([]);
  });

  it("p12: the folder its first builder gets is at the branch's last commit", async () => {
    const w = world();
    // The command runs in a process of its own, so the lane is on the real ledger, in this test's home.
    await Effect.runPromise(
      provided(
        github(w),
        Effect.gen(function* () {
          yield* begin(w.target);
          yield* keep(w.target, toBuild);
        }),
      ).pipe(Effect.provide(Layer.mergeAll(storeLayer, quiet))) as Effect.Effect<void, unknown>,
    );
    const fake = join(w.base, "github.mjs");
    writeFileSync(
      fake,
      `globalThis.fetch = async (input) => {
  const url = new URL(typeof input === "string" ? input : (input.url ?? String(input)));
  const found = url.pathname === "/repos/acme/web";
  const body = found ? { full_name: "acme/web", default_branch: "main", private: true } : { message: "Not Found" };
  return new Response(JSON.stringify(body), { status: found ? 200 : 404, headers: { "content-type": "application/json" } });
};`,
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      XDG_CONFIG_HOME: join(w.base, "xdg"),
      GITHUB_TOKEN: "not-a-real-token",
      NODE_OPTIONS: `--import=${pathToFileURL(fake).href}`,
    };
    delete env.CLAUDE_CODE_SESSION_ID;
    delete env.CODEX_THREAD_ID;
    const out = execFileSync(process.execPath, [BIN, "workspace", "--repo", "acme/web", "--issue", String(ISSUE), "--step", "Build"], {
      cwd: w.root,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const folder = out.trim().split(String.fromCharCode(10)).at(-1)!;
    expect(sh(folder, "rev-parse", "HEAD")).toBe(w.old);
  });

  it("p13: its first builder is refused without the default branch merged in, and the lane stays at the build", async () => {
    const w = world();
    const { why, lane } = await onMachine(
      github(w),
      Effect.gen(function* () {
        yield* begin(w.target);
        yield* keep(w.target, toBuild);
        const got = yield* built(w.target, w.copyWith(false, "built.ts"), REPORT).pipe(Effect.result);
        return { why: got._tag === "Failure" ? String((got.failure as { readonly why?: unknown }).why) : null, lane: (yield* readLane(w.target)).lane._tag };
      }),
    );
    expect(why, "the report is refused").not.toBeNull();
    expect(why).toContain("git merge");
    expect(lane).toBe("Build");
  });

  it("p14: when its checks fail, the branch on GitHub stays at the first lane's commit and nothing is merged", async () => {
    const w = world();
    const hub = github(w);
    const { events } = await carryOn(w, hub, "broken.ts");
    expectContinued(events, w, PR);
    expect(events.map((e) => e._tag)).toContain("ChecksFailed");
    expect(w.at(BRANCH)).toBe(w.old);
    expect(hub.merges).toEqual([]);
  });

  it("p15: when it passes and the branch has an open PR, its commits go on that branch and that PR is the lane's", async () => {
    const w = world();
    const hub = github(w);
    const { lane, events } = await carryOn(w, hub);
    expect(events.map((e) => e._tag), JSON.stringify(lane)).toEqual(expect.arrayContaining(["ChecksPassed", "ReviewPassed"]));
    expect(w.at(BRANCH)).not.toBe(w.old);
    expect(isOnTop(w, w.old, BRANCH)).toBe(true);
    expect(sh(w.origin, "ls-tree", "--name-only", BRANCH)).toContain("built.ts");
    expect(lane).toMatchObject({ pr: PR });
    expect([...hub.prs.keys()]).toEqual([PR]);
  });

  it("p16: when it passes and the branch has no PR, one PR is opened from that branch", async () => {
    const w = world();
    const hub = github(w, false);
    const { lane } = await carryOn(w, hub);
    expect([...hub.prs.values()].map((pr) => pr.branch), JSON.stringify(lane)).toEqual([BRANCH]);
    expect(lane).toMatchObject({ pr: [...hub.prs.keys()][0] });
  });

  it("p17: a commit someone pushed meanwhile stays on the branch, and the lane stops with the reason", async () => {
    const w = world();
    let theirs = "";
    const { lane, events } = await carryOn(w, github(w), "built.ts", () => {
      sh(w.ada, "checkout", "-q", "--detach", w.old);
      theirs = commit(w.ada, "late.ts", "a late commit");
      sh(w.ada, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
    });
    expectContinued(events, w, PR);
    expect(events.map((e) => e._tag)).toContain("ReviewPassed");
    expect(theirs).not.toBe("");
    expect(isOnTop(w, theirs, BRANCH)).toBe(true);
    expect(lane._tag).toBe("Parked");
    if (lane._tag === "Parked") expect(lane.reason.trim()).not.toBe("");
  });

  it("p18: a branch that is not on GitHub for this issue is refused, with the assignees and the lane unchanged", async () => {
    const w = world();
    sh(w.ada, "push", "-q", "origin", `${w.old}:refs/heads/ada/cirak-88`);
    // One that is nowhere, and one that is another issue's.
    for (const branch of ["adda/cirak-8", "ada/cirak-88"]) {
      const hub = github(w);
      const { refused, events } = await onMachine(
        hub,
        Effect.gen(function* () {
          const got = yield* start(w.target, "bora-operator", take(branch)).pipe(Effect.result);
          return { refused: got._tag === "Failure", events: (yield* readLane(w.target)).events };
        }),
      );
      expect(refused, branch).toBe(true);
      expect(hub.assignees(), branch).toEqual([ADA]);
      expect(hub.writes, branch).toEqual([]);
      expect(events, branch).toEqual([]);
    }
  });
});
