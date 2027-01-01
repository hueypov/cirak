import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkPr } from "./check.ts";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import { templateOf } from "./git-template.ts";
import type { Event } from "./lane.ts";
import { Lean, LeanError } from "./lean.ts";
import { saveLane, workspace } from "./local.ts";
import { Store, testLayer } from "./store.ts";
import { next, type Target } from "./work.ts";

// A red check that gets no answer on the default branch stays the PR's, and a warning says why (issue #200). Real git
// projects and real commands; GitHub and the model are stand-ins, and the ledger is in memory.

// No test reads this machine's own Claude logs.
vi.mock("./logs.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./logs.ts")>()),
  childSpends: () => [],
}));

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 8;
const PR = 7;
const FILE = "src/posts.ts";

const made: Array<string> = [];
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.CIRAK_HOME;
});
afterEach(() => {
  if (saved === undefined) delete process.env.CIRAK_HOME;
  else process.env.CIRAK_HOME = saved;
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A check whose end is planned, one for the lane's commit and one for any other. It logs each run outside the copies.
 * `cut` deletes the default branch on origin and then fails, so nobody can fetch that branch any more.
 */
const SCRIPT = `log=$1; name=$2; head=$3; at_head=$4; at_main=$5; origin=$6
commit=$(git rev-parse HEAD)
n=$(( $(grep -c "^$name $commit$" "$log") + 1 ))
echo "$name $commit" >> "$log"
if [ "$commit" = "$head" ]; then where=head; end=$at_head; else where=main; end=$at_main; fi
echo "$name run $n at $where"
case $end in
  pass) exit 0 ;;
  hang) touch "$log.hanging"; exec sleep 60 ;;
  kill) kill -9 $$ ;;
  cut) git -C "$origin" update-ref -d refs/heads/main 2>/dev/null; exit 1 ;;
  *) exit 1 ;;
esac
`;

/** Runs its arguments as a script. Only the lane's commit has it, so a check that starts with it cannot start on main. */
const ON_LANE = "on-lane.sh";

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const commit = (at: string, text: string): string => {
  mkdirSync(join(at, "src"), { recursive: true });
  writeFileSync(join(at, FILE), text);
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", "posts");
  return sh(at, "rev-parse", "HEAD");
};

type End = "pass" | "fail" | "hang" | "kill" | "cut";
/** How a check ends at the lane's commit and on the default branch. `missing`: its command is not there. */
type Ends = { readonly name: string } & ({ readonly head: End; readonly main: End | "missing" } | { readonly head: "missing"; readonly main: "missing" });
type World = {
  readonly root: string;
  readonly sha: string;
  readonly main: string;
  readonly target: Target;
  /** How often the check `name` ran at `commit`. */
  readonly runs: (name: string, commit: string) => number;
  readonly hanging: () => boolean;
};

/** The file in each copy of the project that holds its two commits. */
const COMMITS = "commits.json";
type Commits = Pick<World, "sha" | "main">;

/** A project with a bare origin, and one commit on the issue's lane, which is also PR 7's head. */
const project = templateOf((dir) => {
  process.env.CIRAK_HOME = join(dir, "home");
  const origin = join(dir, "r.git");
  const root = join(dir, "r");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  sh(root, "config", "user.email", "t@t");
  sh(root, "config", "user.name", "t");
  sh(root, "config", "commit.gpgsign", "false");
  const main = commit(root, "export const post = () => 0;\n");
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  const copy = workspace(root, repo, ISSUE, "Build", { _tag: "Default" });
  writeFileSync(join(copy, ON_LANE), '#!/bin/sh\nexec sh "$@"\n', { mode: 0o755 });
  const sha = commit(copy, "export const post = () => 1;\n");
  saveLane(root, { issue: ISSUE, branch: `cirak-${ISSUE}`, published: false }, sha);
  sh(root, "push", "-q", "origin", `${sha}:refs/pull/${PR}/head`, `${sha}:refs/heads/cirak-${ISSUE}`);
  writeFileSync(join(dir, COMMITS), JSON.stringify({ sha, main } satisfies Commits));
});
afterAll(() => project.drop());

/** The test's own copy of the project, with the planned checks. */
const world = (checks: ReadonlyArray<Ends>, install: ReadonlyArray<string> = []): World => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-no-answer-"));
  made.push(dir);
  project.copyTo(dir);
  process.env.CIRAK_HOME = join(dir, "home");
  const root = join(dir, "r");
  const { sha, main } = JSON.parse(readFileSync(join(dir, COMMITS), "utf8")) as Commits;
  const log = join(dir, "log");
  const script = join(dir, "check.sh");
  writeFileSync(log, "");
  writeFileSync(script, SCRIPT);
  const command = ({ name, head, main: onMain }: Ends): ReadonlyArray<string> =>
    head === "missing" ? ["./nowhere.sh"] : [onMain === "missing" ? `./${ON_LANE}` : "sh", script, log, name, sha, head, onMain, join(dir, "r.git")];
  const config: Config = {
    ...defaults,
    github: "none",
    rounds: 1,
    within: 60,
    install: [...install],
    checks: checks.map((check) => ({ name: check.name, run: [...command(check)] })),
  };
  const runs = (name: string, at: string) =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line === `${name} ${at}`).length;
  return { root, sha, main, target: { repo, issue: ISSUE, root, config }, runs, hanging: () => existsSync(`${log}.hanging`) };
};

/** Runs `work`, and lets its commands' time limit pass as soon as one hangs. Only the timeouts are fake. */
const limitOnceHanging = async <A>(w: World, work: () => Promise<A>): Promise<A> => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const poll = setInterval(() => {
    if (!w.hanging()) return;
    clearInterval(poll);
    // Not at once: the process first reads what the command printed.
    setImmediate(() => vi.advanceTimersByTime(w.target.config.within * 1000));
  }, 10);
  try {
    return await work();
  } finally {
    clearInterval(poll);
    vi.useRealTimers();
  }
};

const toCheck: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once" },
  { _tag: "PlanApproved" },
  { _tag: "Built" },
];
/** The pass before review does not say what it ran, so the merge runs the checks itself. */
const toShip = (sha: string): ReadonlyArray<Event> => [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once" },
  { _tag: "PlanApproved" },
  { _tag: "Built", pr: PR },
  { _tag: "ChecksPassed", sha },
  { _tag: "ReviewPassed", sha, judged: [{ id: "c1", version: 1 }] },
];
/** The rule changes are on their own PR, and their checks and review are next. */
const toExamReview = (sha: string): ReadonlyArray<Event> => [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once", exam: [{ path: FILE, change: "post one time", why: "the owner asked" }] },
  { _tag: "PlanApproved" },
  { _tag: "ExamLanded", pr: PR, sha, files: [FILE] },
];

/** Runs `cirak next` once on a lane that holds `events`, and answers what it left. No model runs. */
const runNext = (w: World, events: ReadonlyArray<Event>) => {
  const warnings: Array<string> = [];
  let merges = 0;
  const logger = Logger.make((said) => {
    if (String(said.logLevel).startsWith("Warn")) warnings.push([said.message].flat().map(String).join(" "));
  });
  const no = () => Effect.die("not used in this test");
  const forge = Forge.of({
    canonical: no,
    login: no,
    reviews: no,
    checkRuns: no,
    openPr: no,
    issues: no,
    defaultBranch: () => Effect.succeed("main"),
    prFor: () => Effect.succeed(null),
    issue: () => Effect.succeed({ number: ISSUE, title: "Post once", body: "posts once", open: true, labels: [], url: `https://github.com/o/r/issues/${ISSUE}` }),
    comment: () => Effect.succeed({ url: `https://github.com/o/r/issues/${ISSUE}#issuecomment-1` }),
    setLabel: () => Effect.void,
    closeIssue: () => Effect.void,
    pr: () => Effect.succeed({ head: w.sha, branch: `cirak-${ISSUE}`, state: "open", merged: null, url: `https://github.com/o/r/pull/${PR}` }),
    merge: () =>
      Effect.sync(() => {
        merges++;
        return "c".repeat(40);
      }),
  } as unknown as Forge["Service"]);
  const lean = Lean.of({
    run: () => Effect.fail(new LeanError({ kind: "failed", why: "no model in this test", usd: null, usage: null })),
  } as unknown as Lean["Service"]);
  const rules = rulesOf(w.target.config);
  const work = Effect.gen(function* () {
    const store = yield* Store;
    let kept = yield* store.read(repo, ISSUE, rules);
    for (const event of events) kept = yield* store.append(repo, ISSUE, kept, event, rules);
    yield* next(w.target);
    const after = yield* store.read(repo, ISSUE, rules);
    return { lane: after.lane, added: after.events.slice(events.length), warnings, merges };
  }).pipe(
    Effect.provideService(Forge, forge),
    Effect.provideService(Lean, lean),
    Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([logger]))),
  );
  return Effect.runPromise(work);
};
type Ran = Awaited<ReturnType<typeof runNext>>;

/** What the lane's fix round was given by `from`: the Check step, or the merge. */
const fixOutput = ({ lane }: Ran, from: "checks" | "ci"): string => {
  if (lane._tag !== "Fix") throw new Error(`the lane is at ${lane._tag}, not in a fix round: ${lane._tag === "Parked" ? lane.reason : ""}`);
  if (lane.problem.from !== from) throw new Error(`the fix round is for ${lane.problem.from}, not ${from}`);
  return (lane.problem as { readonly output: string }).output;
};

/** The warnings that name the check `name` and the default branch. */
const notCompared = ({ warnings }: Ran, name: string): ReadonlyArray<string> =>
  warnings.filter((said) => said.includes("default branch") && new RegExp(`\\b${name}\\b`).test(said));

const MAIN_RED = /main is already red/i;
const NOT_STARTED = /could not (be )?start|ENOENT/i;
const TIME_LIMIT = /time limit|timed out|stopped after/i;
const NOT_FETCHED = /fetch/i;

const PASSES: Ends = { name: "unit", head: "pass", main: "pass" };

describe("a red check that gets no answer on the default branch", { timeout: 60_000 }, () => {
  it("p1: at the Check step, a command that cannot start on the default branch gives a fix round with the lane's own output", async () => {
    const w = world([PASSES, { name: "lint", head: "fail", main: "missing" }]);
    const done = await runNext(w, toCheck);
    expect(fixOutput(done, "checks")).toMatch(/lint run \d at head/);
    expect(done.added.map((e) => e._tag)).not.toContain("Stuck");
    expect(w.runs("lint", w.sha)).toBe(2);

    // A check that ends by itself and fails on both still stops the lane, and was compared.
    const both = await runNext(world([PASSES, { name: "lint", head: "fail", main: "fail" }]), toCheck);
    expect(both.lane).toMatchObject({ _tag: "Parked", reason: expect.stringMatching(MAIN_RED) });
    expect(notCompared(both, "lint")).toEqual([]);
  });

  it("p2: at the Check step, a command killed each time on the default branch gives a fix round with the lane's own output", async () => {
    const w = world([{ name: "lint", head: "fail", main: "kill" }]);
    const done = await runNext(w, toCheck);
    expect(w.runs("lint", w.main)).toBeGreaterThanOrEqual(1);
    expect(fixOutput(done, "checks")).toMatch(/lint run \d at head/);
    expect(done.added.map((e) => e._tag)).not.toContain("Stuck");
  });

  it("p3: at the merge, a command that cannot start or is killed on the default branch gives a fix round that names the check", async () => {
    for (const main of ["missing", "kill"] as const) {
      const w = world([PASSES, { name: "lint", head: "fail", main }]);
      const done = await runNext(w, toShip(w.sha));
      expect(w.runs("lint", w.sha), main).toBeGreaterThanOrEqual(1);
      expect(fixOutput(done, "ci"), main).toMatch(/\blint\b/);
      expect(done.merges, main).toBe(0);
    }
  });

  it("p4: at the Check step, a check stopped at the time limit on the default branch gives a fix round and a warning", async () => {
    const w = world([{ name: "lint", head: "fail", main: "hang" }]);
    const done = await limitOnceHanging(w, () => runNext(w, toCheck));
    expect(w.runs("lint", w.main)).toBe(1);
    expect(fixOutput(done, "checks")).toMatch(/lint run \d at head/);
    expect(notCompared(done, "lint")).toEqual([expect.stringMatching(TIME_LIMIT)]);
  });

  it("p5: at the Check step, a default branch that can no longer be fetched gives a fix round and a warning", async () => {
    const w = world([{ name: "lint", head: "cut", main: "pass" }]);
    const done = await runNext(w, toCheck);
    expect(w.runs("lint", w.main)).toBe(0);
    expect(fixOutput(done, "checks")).toMatch(/lint run \d at head/);
    expect(notCompared(done, "lint")).toEqual([expect.stringMatching(NOT_FETCHED)]);
  });

  it("p6: at the Check step, an install that fails on the default branch gives a fix round and a warning", async () => {
    const w = world([{ name: "lint", head: "fail", main: "pass" }], ["sh", "-c", `test -e ${ON_LANE}`]);
    const done = await runNext(w, toCheck);
    expect(w.runs("lint", w.main)).toBe(0);
    expect(fixOutput(done, "checks")).toMatch(/lint run \d at head/);
    expect(notCompared(done, "lint")).toEqual([expect.stringMatching(/install[^]*fail|fail[^]*install/i)]);
  });

  it("p7: at the merge, a time limit on the default branch or a failed fetch of it gives a fix round and a warning with the reason", async () => {
    const slow = world([{ name: "lint", head: "fail", main: "hang" }]);
    const stopped = await limitOnceHanging(slow, () => runNext(slow, toShip(slow.sha)));
    expect(slow.runs("lint", slow.main)).toBe(1);
    expect(fixOutput(stopped, "ci")).toMatch(/\blint\b/);
    expect(notCompared(stopped, "lint")).toEqual([expect.stringMatching(TIME_LIMIT)]);

    const gone = world([{ name: "lint", head: "cut", main: "pass" }]);
    const unfetched = await runNext(gone, toShip(gone.sha));
    expect(gone.runs("lint", gone.main)).toBe(0);
    expect(fixOutput(unfetched, "ci")).toMatch(/\blint\b/);
    expect(notCompared(unfetched, "lint")).toEqual([expect.stringMatching(NOT_FETCHED)]);
  });

  it("p8: at the merge, a check that fails on the default branch stops the lane, and one before it that could not start there is a warning", async () => {
    const w = world([
      { name: "lint", head: "fail", main: "missing" },
      { name: "types", head: "fail", main: "fail" },
    ]);
    const done = await runNext(w, toShip(w.sha));
    if (done.lane._tag !== "Parked") throw new Error(`the lane is at ${done.lane._tag}, not stopped`);
    expect(done.lane.reason).toMatch(MAIN_RED);
    expect(done.lane.reason).toMatch(/\btypes\b/);
    expect(done.lane.reason).not.toMatch(/\blint\b/);
    expect(notCompared(done, "lint")).toEqual([expect.stringMatching(NOT_STARTED)]);
    expect(done.merges).toBe(0);
  });

  it("p9: on the rule changes' PR, a command that cannot start on the default branch sends them back to their writer, with a warning", async () => {
    const w = world([{ name: "lint", head: "fail", main: "missing" }]);
    const done = await runNext(w, toExamReview(w.sha));
    // The writer has no model here, so the lane stops after this event.
    expect(done.added[0]).toMatchObject({ _tag: "ExamRedo", note: expect.stringMatching(/lint run \d at head/) });
    expect(notCompared(done, "lint")).toEqual([expect.stringMatching(NOT_STARTED)]);
  });

  it("p10: at the Check step, a command that can start nowhere gives a fix round that says so, and a warning", async () => {
    const w = world([{ name: "lint", head: "missing", main: "missing" }]);
    const done = await runNext(w, toCheck);
    expect(fixOutput(done, "checks")).toMatch(NOT_STARTED);
    expect(notCompared(done, "lint")).toEqual([expect.stringMatching(NOT_STARTED)]);
  });

  it("p11: `cirak check --pr N` answers red for the PR, with the reason in notCompared, when the command cannot start on the default branch", async () => {
    const w = world([{ name: "lint", head: "fail", main: "missing" }]);
    expect(await checkPr(w.root, PR, w.sha, w.target.config)).toMatchObject({
      _tag: "Red",
      name: "lint",
      output: expect.stringMatching(/lint run \d at head/),
      notCompared: expect.stringMatching(NOT_STARTED),
    });

    // The field is left out when the comparison worked.
    const fine = world([{ name: "lint", head: "fail", main: "pass" }]);
    const compared = await checkPr(fine.root, PR, fine.sha, fine.target.config);
    expect(compared._tag).toBe("Red");
    expect(compared).not.toHaveProperty("notCompared");
  });
});
