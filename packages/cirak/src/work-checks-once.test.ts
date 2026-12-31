import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean, LeanError } from "./lean.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { branchOf, next, say, type Target } from "./work.ts";

// The local checks run once per commit, in a clean environment, and the merge trusts that pass (issue #140). Git and the
// checks are real; GitHub and the reviewer are stand-ins, and the ledger is in memory.

// No test reads this machine's own Claude logs.
vi.mock("./logs.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./logs.ts")>()),
  childSpends: () => [],
}));

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 8;
const PR = 7;
const FILE = "src/posts.ts";
const DRAFT = ".kalfa/decisions/0000-post-once.md";
const TOKEN = "CIRAK_TEST_TOKEN";
const HOSTED = "hosted-suite";

const ENV = ["CIRAK_HOME", "HOME", TOKEN] as const;
const made: Array<string> = [];
let saved: ReadonlyArray<string | undefined> = [];
beforeEach(() => {
  saved = ENV.map((name) => process.env[name]);
});
afterEach(() => {
  ENV.forEach((name, i) => {
    const was = saved[i];
    if (was === undefined) delete process.env[name];
    else process.env[name] = was;
  });
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * One command of the project. It logs, outside the copies: its name, the commit, whether its home is empty, and whether
 * it sees the token. Then it ends as planned:
 * - `pass`: passes
 * - `token`: passes only when it sees the token
 * - `wander`: moves its copy to the commit before, and passes
 * - `again`: leaves a file in its home, and passes from its second run on
 */
const SCRIPT = `log=$1; name=$2; does=$3
home=used
if [ -n "$HOME" ] && [ -d "$HOME" ] && [ -z "$(ls -A "$HOME")" ]; then home=empty; fi
token=hidden
if [ -n "$${TOKEN}" ]; then token=seen; fi
echo "$name $(git rev-parse HEAD) $home $token" >> "$log"
case $does in
  pass) exit 0 ;;
  token) [ "$token" = seen ] ;;
  wander) git checkout -q --detach HEAD~1 ;;
  again) touch "$HOME/used"; [ "$(grep -c "^$name " "$log")" -ge 2 ] ;;
  *) exit 1 ;;
esac
`;
type Does = "pass" | "token" | "wander" | "again";

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const commit = (at: string, files: Readonly<Record<string, string>>): string => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), text);
  }
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", "posts");
  return sh(at, "rev-parse", "HEAD");
};

type Ran = { readonly name: string; readonly commit: string; readonly home: string; readonly token: string };
type Setup = {
  readonly checks: Readonly<Record<string, Does>>;
  readonly rounds?: number;
  readonly github?: Config["github"];
  /** Files the work adds beside its code. */
  readonly more?: Readonly<Record<string, string>>;
};
type World = {
  readonly origin: string;
  readonly sha: string;
  readonly target: Target;
  readonly names: ReadonlyArray<string>;
  readonly ran: () => ReadonlyArray<Ran>;
};

/** A project with a bare origin, an owner's home that is not empty, a token, and one commit on PR 7's branch. */
const world = ({ checks, rounds = 1, github = "none", more = {} }: Setup): World => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-checks-once-"));
  made.push(dir);
  const owner = join(dir, "owner");
  mkdirSync(owner);
  writeFileSync(join(owner, "notes.txt"), "the owner's own file\n");
  process.env.HOME = owner;
  process.env.CIRAK_HOME = join(dir, "cirak");
  process.env[TOKEN] = "a-secret";

  const origin = join(dir, "r.git");
  const root = join(dir, "r");
  const log = join(dir, "log");
  const script = join(dir, "command.sh");
  writeFileSync(log, "");
  writeFileSync(script, SCRIPT);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  sh(root, "config", "user.email", "t@t");
  sh(root, "config", "user.name", "t");
  sh(root, "config", "commit.gpgsign", "false");
  commit(root, { [FILE]: "export const post = () => 0;\n" });
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  sh(root, "fetch", "-q", "origin", "+refs/heads/main:refs/cirak/base");

  const command = (name: string, does: Does) => ["sh", script, log, name, does];
  const names = Object.keys(checks);
  const config: Config = {
    ...defaults,
    github,
    rounds,
    within: 60,
    install: command("install", "pass"),
    checks: Object.entries(checks).map(([name, does]) => ({ name, run: command(name, does) })),
  };
  const target: Target = { repo, issue: ISSUE, root, config };
  const copy = join(dir, "copy");
  sh(root, "worktree", "add", "--detach", "--quiet", copy, "main");
  const sha = commit(copy, { [FILE]: "export const post = () => 1;\n", ...more });
  sh(root, "push", "-q", "origin", `${sha}:refs/heads/${branchOf(target)}`);
  sh(root, "update-ref", `refs/cirak/lane/${ISSUE}`, sha);
  // As GitHub does, the PR's own ref follows its branch.
  sh(origin, "symbolic-ref", `refs/pull/${PR}/head`, `refs/heads/${branchOf(target)}`);
  const ran = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line): Ran => {
        const [name, at, home, token] = line.split(" ");
        return { name: name!, commit: at!, home: home!, token: token! };
      });
  return { origin, sha, target, names, ran };
};

const timesAt = (ran: ReadonlyArray<Ran>, name: string, sha: string) => ran.filter((r) => r.name === name && r.commit === sha).length;

const toBuild: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once" },
  { _tag: "PlanApproved" },
];
const toCheck: ReadonlyArray<Event> = [...toBuild, { _tag: "Built", pr: PR }];
/** A lane whose review failed with no fix round left. Its pass is one from before this change. */
const toStop = (sha: string, record?: string): ReadonlyArray<Event> => [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once", ...(record === undefined ? {} : { record }) },
  { _tag: "PlanApproved" },
  { _tag: "Built", pr: PR },
  { _tag: "ChecksPassed", sha },
  { _tag: "ReviewFailed", sha, findings: ["it could post twice"], breaks: [false] },
];

/** A review sheet that passes the one line it judges. */
const PASSING = {
  rows: [{ id: "c1", grade: "pass", where: [{ file: FILE, first: 1, last: 1 }], says: "read the changed line", limit: null }],
  findings: [],
  skipped: [],
  gaps: [],
};

/**
 * Runs `cirak next` on a lane that holds `events`, and answers what it left. `approve`: the owner says yes first, or
 * after a first `next`. `reviewer`: whether a reviewer that passes the work is there; without one a review stops.
 */
const drive = (w: World, events: ReadonlyArray<Event>, how: { readonly approve?: "first" | "between"; readonly reviewer?: boolean; readonly hosted?: "green" | "red" } = {}) => {
  const merges: Array<{ readonly pr: number; readonly sha: string; readonly before: ReadonlyArray<Ran> }> = [];
  const statuses: Array<{ readonly sha: string; readonly context: string; readonly state: string }> = [];
  const no = () => Effect.die("not used in this test");
  const forge = Forge.of({
    canonical: no,
    login: no,
    reviews: no,
    openPr: no,
    issues: no,
    checkRuns: () => Effect.succeed([]),
    githubChecks: () =>
      Effect.succeed({ complete: true, contexts: [{ kind: "check", name: HOSTED, required: true, state: how.hosted ?? "green" }] }),
    postStatus: (_repo: Repo, sha: string, status: { readonly context: string; readonly state: string }) =>
      Effect.sync(() => {
        statuses.push({ sha, context: status.context, state: status.state });
      }),
    defaultBranch: () => Effect.succeed("main"),
    prFor: () => Effect.succeed(PR),
    issue: () => Effect.succeed({ title: "Post once", body: "posts once", open: true, url: `https://github.com/o/r/issues/${ISSUE}` }),
    comment: () => Effect.succeed({ url: `https://github.com/o/r/issues/${ISSUE}#issuecomment-1` }),
    setLabel: () => Effect.void,
    closeIssue: () => Effect.void,
    pr: () =>
      Effect.sync(() => ({
        head: sh(w.origin, "rev-parse", `refs/heads/${branchOf(w.target)}`),
        branch: branchOf(w.target),
        state: "open",
        merged: null,
        url: `https://github.com/o/r/pull/${PR}`,
      })),
    merge: (_repo: Repo, ready: { readonly pr: number; readonly sha: string }) =>
      Effect.sync(() => {
        merges.push({ pr: ready.pr, sha: ready.sha, before: w.ran() });
        return "c".repeat(40);
      }),
  } as unknown as Forge["Service"]);
  const lean = Lean.of({
    run: () =>
      how.reviewer
        ? Effect.succeed({ session: "s1", form: PASSING, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 })
        : Effect.fail(new LeanError({ kind: "failed", why: "no model in this test", usd: null, usage: null })),
  } as unknown as Lean["Service"]);
  const rules = rulesOf(w.target.config);
  const work = Effect.gen(function* () {
    const store = yield* Store;
    let kept: Kept = yield* store.read(repo, ISSUE, rules);
    for (const event of events) kept = yield* store.append(repo, ISSUE, kept, event, rules);
    if (how.approve === "between") yield* next(w.target);
    if (how.approve !== undefined) yield* say(w.target, "approve");
    yield* next(w.target);
    const after = yield* store.read(repo, ISSUE, rules);
    return { lane: after.lane, added: after.events.slice(events.length), merges, statuses };
  }).pipe(
    Effect.provideService(Forge, forge),
    Effect.provideService(Lean, lean),
    Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
  );
  return Effect.runPromise(work);
};

const mergedOf = (merges: ReadonlyArray<{ readonly pr: number; readonly sha: string }>) => merges.map(({ pr, sha }) => ({ pr, sha }));
const THREE = { typecheck: "pass", test: "pass", gitleaks: "pass" } as const;

describe("the checks run once, in a clean environment", { timeout: 60_000 }, () => {
  it("p1: work whose checks passed before review merges with each check run exactly once at its commit", async () => {
    const w = world({ checks: THREE, rounds: 0 });
    const { lane, merges } = await drive(w, toStop(w.sha), { approve: "first" });
    expect(mergedOf(merges)).toEqual([{ pr: PR, sha: w.sha }]);
    expect(lane._tag).toBe("Done");
    for (const name of w.names) expect(timesAt(w.ran(), name, w.sha), name).toBe(1);
  });

  it("p2: the rule changes' own PR merges after the owner's yes with each check run exactly once at its commit", async () => {
    const w = world({ checks: THREE });
    const landed: ReadonlyArray<Event> = [
      { _tag: "Triaged", doneWhen: ["posts once"] },
      { _tag: "Planned", plan: "Post once", exam: [{ path: FILE, change: "post one time", why: "the owner asked" }] },
      { _tag: "PlanApproved" },
      { _tag: "ExamLanded", pr: PR, sha: w.sha, files: [FILE] },
    ];
    const { added, merges } = await drive(w, landed, { approve: "between", reviewer: true });
    expect(added.map((e) => e._tag)).toEqual(["ExamReviewed", "ExamApproved", "ExamMerged"]);
    expect(mergedOf(merges)).toEqual([{ pr: PR, sha: w.sha }]);
    for (const name of w.names) expect(timesAt(w.ran(), name, w.sha), name).toBe(1);
  });

  it("p3: the commit that gives a decision record its PR's number has every check run at it before it merges", async () => {
    const w = world({ checks: THREE, rounds: 0, more: { [DRAFT]: "# Post once\n\nTwo posts confuse the reader.\n" } });
    const { merges } = await drive(w, toStop(w.sha, DRAFT), { approve: "first" });
    expect(merges).toHaveLength(1);
    const { sha, before } = merges[0]!;
    expect(sha).not.toBe(w.sha);
    for (const name of w.names) {
      // The checks had passed at the commit before it.
      expect(timesAt(before, name, w.sha), name).toBeGreaterThanOrEqual(1);
      expect(timesAt(before, name, sha), name).toBeGreaterThanOrEqual(1);
    }
  });

  it("p4: a pass recorded before this change is not trusted: the checks run once more, and one that fails blocks the merge", async () => {
    const toShip = (sha: string): ReadonlyArray<Event> => [
      ...toCheck,
      { _tag: "ChecksPassed", sha },
      { _tag: "ReviewPassed", sha, judged: [{ id: "c1", version: 1 }] },
    ];
    const good = world({ checks: THREE });
    const passed = await drive(good, toShip(good.sha));
    expect(mergedOf(passed.merges)).toEqual([{ pr: PR, sha: good.sha }]);
    for (const name of good.names) expect(timesAt(passed.merges[0]!.before, name, good.sha), name).toBe(1);

    // This one passed only because it could read the owner's token.
    const leaning = world({ checks: { typecheck: "pass", deploy: "token" } });
    const failed = await drive(leaning, toShip(leaning.sha));
    expect(timesAt(leaning.ran(), "deploy", leaning.sha)).toBeGreaterThanOrEqual(1);
    expect(failed.merges).toEqual([]);
    expect(failed.lane._tag).not.toBe("Done");
  });

  it("p5: before review, the install and every check start with an empty home and do not see the owner's token", async () => {
    // The last check fails once, so its second run, in a copy of its own, is seen too.
    const w = world({ checks: { typecheck: "pass", test: "pass", flaky: "again" } });
    // No reviewer is there, so the lane never reaches the merge: every run is one before review.
    const { merges } = await drive(w, toCheck);
    expect(merges).toEqual([]);
    const ran = w.ran();
    for (const name of ["install", ...w.names]) expect(timesAt(ran, name, w.sha), name).toBeGreaterThanOrEqual(1);
    expect(timesAt(ran, "flaky", w.sha)).toBe(2);
    for (const { name, home, token } of ran) expect({ name, home, token }).toEqual({ name, home: "empty", token: "hidden" });
  });

  it("p6: a check that passes only with the owner's token, on the work and on main, stops the lane with main already red", async () => {
    const w = world({ checks: { deploy: "token" } });
    const { lane, added } = await drive(w, toCheck);
    expect(lane).toMatchObject({ _tag: "Parked", reason: expect.stringContaining("main is already red") });
    expect(added.map((e) => e._tag)).not.toContain("ChecksPassed");
  });

  it("p7: a check that moves its copy to another commit and exits with success stops the lane, with no pass recorded", async () => {
    const w = world({ checks: { wanders: "wander", test: "pass" } });
    const { lane, added, merges } = await drive(w, toCheck);
    expect(timesAt(w.ran(), "wanders", w.sha)).toBeGreaterThanOrEqual(1);
    expect(added.map((e) => e._tag)).not.toContain("ChecksPassed");
    // The reason is about the commit, in whatever words.
    expect(lane).toMatchObject({ _tag: "Parked", reason: expect.stringMatching(/commit/i) });
    expect(merges).toEqual([]);
  });

  it("p8: a red GitHub check that counts sends work whose local checks passed back for a fix that names it", async () => {
    const w = world({ checks: THREE, github: "every" });
    const { lane, added, merges } = await drive(w, toCheck, { reviewer: true, hosted: "red" });
    expect(added.find((e) => e._tag === "ChecksPassed")).toMatchObject({ sha: w.sha });
    expect(merges).toEqual([]);
    if (lane._tag !== "Fix") throw new Error(`the lane is at ${lane._tag}, not in a fix round`);
    expect(JSON.stringify(lane.problem)).toContain(HOSTED);
  });

  it("p9: the merged commit has a successful cirak/checks status", async () => {
    const w = world({ checks: THREE, rounds: 0 });
    const { merges, statuses } = await drive(w, toStop(w.sha), { approve: "first" });
    expect(mergedOf(merges)).toEqual([{ pr: PR, sha: w.sha }]);
    // GitHub shows the last one posted.
    expect(statuses.findLast((s) => s.sha === w.sha && s.context === "cirak/checks")).toMatchObject({ state: "success" });
  });
});
