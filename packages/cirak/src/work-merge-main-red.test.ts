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

// A check that gets its first run at the merge, and is red on the default branch too, stops the lane (issue #168). The
// two rules of #143 on what a recorded pass covers are here as well. Git and the checks are real; GitHub and the model
// are stand-ins, and the ledger is in memory. The settings may differ between two `next`.

// No test reads this machine's own Claude logs.
vi.mock("./logs.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./logs.ts")>()),
  childSpends: () => [],
}));

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 8;
const PR = 7;
const FILE = "src/posts.ts";

const ENV = ["CIRAK_HOME", "HOME"] as const;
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
 * One command of the project. Its ends are planned: `pass` or `fail` for its first, second, ... run at the PR's commit,
 * and at any other commit; the last one repeats. It logs its label and the commit, outside the copies.
 */
const SCRIPT = `log=$1; label=$2; head=$3; at_head=$4; at_main=$5
commit=$(git rev-parse HEAD)
n=$(( $(grep -c "^$label $commit$" "$log") + 1 ))
echo "$label $commit" >> "$log"
if [ "$commit" = "$head" ]; then plan=$at_head; else plan=$at_main; fi
i=0
for end in $plan; do
  i=$((i + 1))
  [ "$i" -ge "$n" ] && break
done
echo "run $n ends with $end"
[ "$end" = pass ]
`;

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const commit = (at: string, text: string): string => {
  mkdirSync(dirname(join(at, FILE)), { recursive: true });
  writeFileSync(join(at, FILE), text);
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", "posts");
  return sh(at, "rev-parse", "HEAD");
};

type Ran = { readonly label: string; readonly commit: string };
/** `label`: what the command logs. `head` and `main`: how it ends at the PR's commit and on the default branch. */
type Command = { readonly label: string; readonly head?: string; readonly main?: string };
type Check = Command & { readonly name: string };
type World = {
  readonly origin: string;
  /** The commit on the PR's branch. */
  readonly sha: string;
  /** The tip of the default branch. */
  readonly main: string;
  readonly branch: string;
  /** The project with these settings, each time in new objects, as a new `cirak next` reads them. */
  readonly set: (checks: ReadonlyArray<Check>, install?: Command) => Target;
  readonly ran: () => ReadonlyArray<Ran>;
};

// No label holds a check's name or the word install, so a reason that only shows a command does not name the check.
const SETUP: Command = { label: "cmd-0" };
const TEST: Check = { name: "test", label: "cmd-1" };
const LINT: Check = { name: "lint", label: "cmd-2" };

/** A project with a bare origin, one commit on main, and one commit on top of it on PR 7's branch. */
const world = (): World => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-merge-"));
  made.push(dir);
  const owner = join(dir, "owner");
  mkdirSync(owner);
  process.env.HOME = owner;
  process.env.CIRAK_HOME = join(dir, "cirak");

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
  const main = commit(root, "export const post = () => 0;\n");
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  sh(root, "fetch", "-q", "origin", "+refs/heads/main:refs/cirak/base");

  const branch = branchOf({ repo, issue: ISSUE, root, config: defaults });
  const copy = join(dir, "copy");
  sh(root, "worktree", "add", "--detach", "--quiet", copy, "main");
  const sha = commit(copy, "export const post = () => 1;\n");
  sh(root, "push", "-q", "origin", `${sha}:refs/heads/${branch}`);
  sh(root, "update-ref", `refs/cirak/lane/${ISSUE}`, sha);
  // As GitHub does, the PR's own ref follows its branch.
  sh(origin, "symbolic-ref", `refs/pull/${PR}/head`, `refs/heads/${branch}`);

  const command = ({ label, head = "pass", main: onMain = "pass" }: Command) => ["sh", script, log, label, sha, head, onMain];
  const set = (checks: ReadonlyArray<Check>, install = SETUP): Target => {
    const config: Config = {
      ...defaults,
      github: "none",
      within: 60,
      rounds: 2,
      // The lane stops for the owner's yes before the merge.
      ship: { ...defaults.ship, ask: true },
      install: command(install),
      checks: checks.map((check) => ({ name: check.name, run: command(check) })),
    };
    return { repo, issue: ISSUE, root, config };
  };
  const ran = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line): Ran => {
        const [label, at] = line.split(" ");
        return { label: label!, commit: at! };
      });
  return { origin, sha, main, branch, set, ran };
};

const timesAt = (ran: ReadonlyArray<Ran>, { label }: Command, sha: string) => ran.filter((r) => r.label === label && r.commit === sha).length;

/** The work is on its PR, and the Check step is next. */
const toCheck: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once" },
  { _tag: "PlanApproved" },
  { _tag: "Built", pr: PR },
];
/** The rule changes are on their own PR, and their checks and review are next. */
const toExamReview = (sha: string): ReadonlyArray<Event> => [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once", exam: [{ path: FILE, change: "post one time", why: "the owner asked" }] },
  { _tag: "PlanApproved" },
  { _tag: "ExamLanded", pr: PR, sha, files: [FILE] },
];

/** A review sheet that passes the one line it judges. */
const PASSING = {
  rows: [{ id: "c1", grade: "pass", where: [{ file: FILE, first: 1, last: 1 }], says: "read the changed line", limit: null }],
  findings: [],
  skipped: [],
  gaps: [],
};

type Merge = { readonly pr: number; readonly sha: string; readonly before: ReadonlyArray<Ran> };
type How = {
  /** The settings of a `next` that runs until the lane stops for a yes. Left out: the lane already waits for it. */
  readonly first?: Target;
  /** The settings of the `next` after the owner's yes. */
  readonly then: Target;
};

/** Runs `cirak next` on a lane that holds `events`, with the owner's yes before the last one. */
const drive = (w: World, events: ReadonlyArray<Event>, how: How) => {
  const merges: Array<Merge> = [];
  // The reviewer answers until the owner's yes. A model asked after it is counted, and gives nothing.
  let approved = false;
  let asked = 0;
  const no = () => Effect.die("not used in this test");
  const forge = Forge.of({
    canonical: no,
    login: no,
    reviews: no,
    openPr: no,
    issues: no,
    checkRuns: () => Effect.succeed([]),
    postStatus: () => Effect.void,
    defaultBranch: () => Effect.succeed("main"),
    prFor: () => Effect.succeed(PR),
    issue: () => Effect.succeed({ title: "Post once", body: "posts once", open: true, url: `https://github.com/o/r/issues/${ISSUE}` }),
    comment: () => Effect.succeed({ url: `https://github.com/o/r/issues/${ISSUE}#issuecomment-1` }),
    setLabel: () => Effect.void,
    closeIssue: () => Effect.void,
    pr: () =>
      Effect.sync(() => ({
        head: sh(w.origin, "rev-parse", `refs/heads/${w.branch}`),
        branch: w.branch,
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
      Effect.suspend(() => {
        if (!approved) return Effect.succeed({ session: "s1", form: PASSING, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 });
        asked++;
        return Effect.fail(new LeanError({ kind: "failed", why: "no model in this test", usd: null, usage: null }));
      }),
  } as unknown as Lean["Service"]);
  const rules = rulesOf(how.then.config);
  const work = Effect.gen(function* () {
    const store = yield* Store;
    let kept: Kept = yield* store.read(repo, ISSUE, rules);
    for (const event of events) kept = yield* store.append(repo, ISSUE, kept, event, rules);
    if (how.first !== undefined) yield* next(how.first);
    const stop = { lane: (yield* store.read(repo, ISSUE, rules)).lane, ran: w.ran(), merges: merges.length };
    yield* say(how.then, "approve");
    approved = true;
    const answer = yield* next(how.then);
    const after = yield* store.read(repo, ISSUE, rules);
    return { stop, mover: answer.mover, lane: after.lane, tags: after.events.map((e) => e._tag), merges, asked, since: w.ran().slice(stop.ran.length) };
  }).pipe(
    Effect.provideService(Forge, forge),
    Effect.provideService(Lean, lean),
    Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
  );
  return Effect.runPromise(work);
};

type Driven = Awaited<ReturnType<typeof drive>>;

/** Why the lane stopped for a person. */
const reasonOf = ({ lane, mover }: Driven): string => {
  expect(mover).toBe("person");
  if (lane._tag !== "Parked") throw new Error(`the lane is at ${lane._tag}, not stopped`);
  return lane.reason;
};

/** The lane stopped at the merge of the work's PR with no round used. */
const noRoundSpent = ({ lane, tags }: Driven) => {
  expect(tags).not.toContain("CiFailed");
  expect(tags).not.toContain("ChecksFailed");
  expect(lane).toMatchObject({ _tag: "Parked", from: { round: 0 } });
};

/** What the lane's fix round was given, as text. */
const fixProblem = ({ lane }: Driven): string => {
  if (lane._tag !== "Fix") throw new Error(`the lane is at ${lane._tag}, not in a fix round: ${lane._tag === "Parked" ? lane.reason : ""}`);
  return JSON.stringify(lane.problem);
};

const MAIN_RED = /main is already red/i;

describe("a check that is red at the merge is tried on the default branch", { timeout: 60_000 }, () => {
  it("p1: a new check that fails at the merge of the work's PR and on the default branch stops the lane with no fix round", async () => {
    const w = world();
    const done = await drive(w, toCheck, { first: w.set([TEST]), then: w.set([TEST, { ...LINT, head: "fail", main: "fail" }]) });
    expect(done.stop.lane._tag).toBe("AwaitShipOk");
    expect(timesAt(done.since, LINT, w.sha)).toBeGreaterThanOrEqual(1);

    const reason = reasonOf(done);
    expect(reason).toMatch(MAIN_RED);
    expect(reason).toContain("lint");
    expect(timesAt(done.since, LINT, w.main)).toBeGreaterThanOrEqual(1);
    expect(done.merges).toEqual([]);
    noRoundSpent(done);
  });

  it("p2: a new check that fails at the merge of the rule changes' PR and on the default branch stops the lane, and the writer gets nothing back", async () => {
    const w = world();
    const done = await drive(w, toExamReview(w.sha), { first: w.set([TEST]), then: w.set([TEST, { ...LINT, head: "fail", main: "fail" }]) });
    expect(done.stop.lane._tag).toBe("AwaitExamOk");
    expect(timesAt(done.since, LINT, w.sha)).toBeGreaterThanOrEqual(1);

    const reason = reasonOf(done);
    expect(reason).toMatch(MAIN_RED);
    expect(reason).toContain("lint");
    expect(done.tags).not.toContain("ExamRedo");
    expect(done.asked).toBe(0);
    expect(done.merges).toEqual([]);
  });

  it("p3: with two checks red at the merge, the second one being red on the default branch is enough to stop the lane", async () => {
    const w = world();
    const own: Check = { name: "typecheck", label: "cmd-3", head: "fail", main: "pass" };
    const done = await drive(w, toCheck, { first: w.set([TEST]), then: w.set([TEST, own, { ...LINT, head: "fail", main: "fail" }]) });
    expect(done.stop.lane._tag).toBe("AwaitShipOk");
    for (const check of [own, LINT]) expect(timesAt(done.since, check, w.sha), check.name).toBeGreaterThanOrEqual(1);

    expect(reasonOf(done)).toContain("lint");
    noRoundSpent(done);
    expect(done.merges).toEqual([]);
  });

  it("p4: a changed install that fails at the merge and on the default branch stops the lane with no fix round", async () => {
    const w = world();
    const broken: Command = { label: "cmd-4", head: "fail", main: "fail" };
    const done = await drive(w, toCheck, { first: w.set([TEST]), then: w.set([TEST], broken) });
    expect(done.stop.lane._tag).toBe("AwaitShipOk");
    expect(timesAt(done.since, broken, w.sha)).toBeGreaterThanOrEqual(1);

    const reason = reasonOf(done);
    expect(reason).toMatch(MAIN_RED);
    expect(reason).toMatch(/install/i);
    noRoundSpent(done);
    expect(done.merges).toEqual([]);
  });

  it("an install that fails on both, and is changed on the default branch meanwhile, does not make main red (#202)", async () => {
    const w = world();
    const broken: Command = { label: "cmd-4", head: "fail", main: "fail" };
    // The merge step reads the broken install when it starts, and the next one from then on.
    const { config: old } = w.set([TEST], broken);
    const now = w.set([TEST]);
    let reads = 0;
    const done = await drive(w, toExamReview(w.sha), { first: now, then: { ...now, settingsAt: () => (reads++ === 0 ? old : now.config) } });
    expect(timesAt(done.since, broken, w.main)).toBeGreaterThanOrEqual(1);
    expect(done.merges.map(({ pr, sha }) => ({ pr, sha }))).toEqual([{ pr: PR, sha: w.sha }]);
  });

  it("p5: a new check that fails at the merge and passes on the default branch goes to a fix round that names it", async () => {
    const w = world();
    const done = await drive(w, toCheck, { first: w.set([TEST]), then: w.set([TEST, { ...LINT, head: "fail", main: "pass" }]) });
    expect(done.stop.lane._tag).toBe("AwaitShipOk");
    expect(fixProblem(done)).toContain("lint");
    expect(done.merges).toEqual([]);
  });

  it("p6: a check that fails once and then passes on the default branch does not make main red at the merge", async () => {
    const w = world();
    const done = await drive(w, toCheck, { first: w.set([TEST]), then: w.set([TEST, { ...LINT, head: "fail", main: "fail pass" }]) });
    expect(done.stop.lane._tag).toBe("AwaitShipOk");
    expect(fixProblem(done)).not.toMatch(MAIN_RED);
    expect(done.tags).not.toContain("Stuck");
    expect(done.merges).toEqual([]);
  });
});

describe("what a recorded pass covers at the merge", { timeout: 60_000 }, () => {
  it("p7: a check with a new name and the command of a check that passed runs at the PR's commit before the merge", async () => {
    const w = world();
    const renamed: Check = { ...TEST, name: "unit" };
    const { stop, merges } = await drive(w, toCheck, { first: w.set([TEST]), then: w.set([renamed]) });
    expect(stop.lane._tag).toBe("AwaitShipOk");
    expect(timesAt(stop.ran, TEST, w.sha)).toBe(1);
    expect(merges.map(({ pr, sha }) => ({ pr, sha }))).toEqual([{ pr: PR, sha: w.sha }]);
    expect(timesAt(merges[0]!.before.slice(stop.ran.length), renamed, w.sha)).toBeGreaterThanOrEqual(1);
  });

  it("p8: two clean passes at one commit that each ran one of the two checks do not count together", async () => {
    /** The lane passed with only the first check, and after a recheck at the same commit with only the second. */
    const partial = (w: World): ReadonlyArray<Event> => {
      const passed = (check: Check): Event => {
        const { install, checks } = w.set([check]).config;
        return { _tag: "ChecksPassed", sha: w.sha, clean: true, covered: { install, checks } };
      };
      return [
        ...toCheck,
        passed(TEST),
        { _tag: "Stuck", reason: "the review could not run" },
        { _tag: "Resumed", recheck: true },
        passed(LINT),
        { _tag: "ReviewPassed", sha: w.sha, judged: [{ id: "c1", version: 1 }] },
      ];
    };
    // Each pass is one the merge trusts for its own check, so it is not some other fault that makes the checks run below.
    for (const check of [TEST, LINT]) {
      const alone = world();
      const { merges } = await drive(alone, partial(alone), { then: alone.set([check]) });
      expect(merges, check.name).toEqual([{ pr: PR, sha: alone.sha, before: [] }]);
    }

    const w = world();
    const { stop, merges } = await drive(w, partial(w), { then: w.set([TEST, LINT]) });
    expect(stop.lane._tag).toBe("AwaitShipOk");
    expect(merges.map(({ pr, sha }) => ({ pr, sha }))).toEqual([{ pr: PR, sha: w.sha }]);
    for (const check of [TEST, LINT]) expect(timesAt(merges[0]!.before, check, w.sha), check.name).toBeGreaterThanOrEqual(1);
  });
});
