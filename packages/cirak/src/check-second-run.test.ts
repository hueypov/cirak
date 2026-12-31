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
import { type Event, fold, start } from "./lane.ts";
import { Lean, LeanError } from "./lean.ts";
import { localAt, runLocal } from "./local-checks.ts";
import { saveLane, workspace } from "./local.ts";
import { Store, testLayer } from "./store.ts";
import { commentOf, next, type Target } from "./work.ts";

// A failed check runs once more before it costs a fix round (issue #128). Real git projects and real commands; GitHub
// and the model are stand-ins, and the ledger is in memory. The project is built once and copied for each test.

// No test reads this machine's own Claude logs.
vi.mock("./logs.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./logs.ts")>()),
  childSpends: () => [],
}));

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 8;
const PR = 7;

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
 * A check whose ends are planned: `pass`, `fail` or `hang` for its first, second, ... run at a commit; the last one
 * repeats. It logs each run outside the copies: its name, the commit, whether a check ran in this copy before it, and
 * whether the install did. A run that hangs says so in a file beside the log, after its output.
 */
const SCRIPT = `log=$1; name=$2; head=$3; at_head=$4; at_main=$5
commit=$(git rev-parse HEAD)
n=$(( $(grep -c "^$name $commit " "$log") + 1 ))
copy=fresh; [ -e leftover ] && copy=used
install=bare; [ -e installed ] && install=installed
touch leftover
echo "$name $commit $copy $install" >> "$log"
if [ "$commit" = "$head" ]; then where=head; plan=$at_head; else where=main; plan=$at_main; fi
i=0
for end in $plan; do
  i=$((i + 1))
  [ "$i" -ge "$n" ] && break
done
echo "$name run $n at $where"
case $end in
  pass) exit 0 ;;
  hang) touch "$log.hanging"; exec sleep 60 ;;
  *) echo "Test timed out in 5000ms"; exit 1 ;;
esac
`;

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const commit = (at: string, text: string): string => {
  mkdirSync(join(at, "src"), { recursive: true });
  writeFileSync(join(at, "src", "posts.ts"), text);
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", "posts");
  return sh(at, "rev-parse", "HEAD");
};

/** How a check ends at the lane's commit, and on the default branch. */
type Ends = { readonly name: string; readonly head: string; readonly main?: string };
type Ran = { readonly name: string; readonly commit: string; readonly copy: string; readonly install: string };
type World = {
  readonly root: string;
  readonly sha: string;
  readonly main: string;
  readonly target: Target;
  readonly runs: (name: string, commit: string) => ReadonlyArray<Ran>;
  /** Whether a run printed its output and hangs now. */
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
  const sha = commit(workspace(root, repo, ISSUE, "Build", { _tag: "Default" }), "export const post = () => 1;\n");
  saveLane(root, { issue: ISSUE, branch: `cirak-${ISSUE}`, published: false }, sha);
  sh(root, "push", "-q", "origin", `${sha}:refs/pull/${PR}/head`, `${sha}:refs/heads/cirak-${ISSUE}`);
  writeFileSync(join(dir, COMMITS), JSON.stringify({ sha, main } satisfies Commits));
});
afterAll(() => project.drop());

/** The test's own copy of the project, with the planned checks. */
const world = (checks: ReadonlyArray<Ends>, within = 60): World => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-second-run-"));
  made.push(dir);
  project.copyTo(dir);
  process.env.CIRAK_HOME = join(dir, "home");
  const root = join(dir, "r");
  const { sha, main } = JSON.parse(readFileSync(join(dir, COMMITS), "utf8")) as Commits;
  const log = join(dir, "log");
  const script = join(dir, "check.sh");
  writeFileSync(log, "");
  writeFileSync(script, SCRIPT);
  const config: Config = {
    ...defaults,
    github: "none",
    rounds: 1,
    within,
    install: ["touch", "installed"],
    checks: checks.map((c) => ({ name: c.name, run: ["sh", script, log, c.name, sha, c.head, c.main ?? "pass"] })),
  };
  const runs = (name: string, at: string) =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line): Ran => {
        const [ran, on, copy, install] = line.split(" ");
        return { name: ran!, commit: on!, copy: copy!, install: install! };
      })
      .filter((r) => r.name === name && r.commit === at);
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

const toBuild: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once" },
  { _tag: "PlanApproved" },
];
const toCheck: ReadonlyArray<Event> = [...toBuild, { _tag: "Built" }];
const toShip = (sha: string): ReadonlyArray<Event> => [
  ...toBuild,
  { _tag: "Built", pr: PR },
  { _tag: "ChecksPassed", sha },
  { _tag: "ReviewPassed", sha, judged: [{ id: "c1", version: 1 }] },
];

/** Runs `cirak next` once on a lane that holds `events`, and answers what it left. No model runs, so a review stops. */
const runNext = (w: World, events: ReadonlyArray<Event>) => {
  const comments: Array<string> = [];
  const warnings: Array<string> = [];
  let merges = 0;
  const logger = Logger.make((said) => {
    if (String(said.logLevel).startsWith("Warn")) warnings.push(JSON.stringify(said.message));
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
    comment: (_repo: Repo, _on: number, body: string) =>
      Effect.sync(() => {
        comments.push(body);
        return { url: `https://github.com/o/r/issues/${ISSUE}#issuecomment-1` };
      }),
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
    const answer = yield* next(w.target);
    const after = yield* store.read(repo, ISSUE, rules);
    return { answer, lane: after.lane, events: after.events, added: after.events.slice(events.length), comments, warnings, merges };
  }).pipe(
    Effect.provideService(Forge, forge),
    Effect.provideService(Lean, lean),
    Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([logger]))),
  );
  return Effect.runPromise(work);
};

/** What the lane's fix round was given, when that is a failed check's output. */
const fixOutput = (lane: Awaited<ReturnType<typeof runNext>>["lane"]): string => {
  if (lane._tag !== "Fix" || lane.problem.from !== "checks") throw new Error(`the lane is at ${lane._tag}, not in a fix round for the checks`);
  return lane.problem.output;
};

const NEEDED = "Needed a second run: ";

describe("a failed check runs once more", { timeout: 60_000 }, () => {
  it("p1: a check that passes its second run lets the later checks run and the lane go on with its fix round unused", async () => {
    const w = world([
      { name: "typecheck", head: "pass" },
      { name: "test", head: "fail pass" },
      { name: "gitleaks", head: "pass" },
    ]);
    const { added, events } = await runNext(w, toCheck);
    expect(added[0]).toMatchObject({ _tag: "ChecksPassed", sha: w.sha });
    expect(added.map((e) => e._tag)).not.toContain("ChecksFailed");
    expect(w.runs("test", w.sha)).toHaveLength(2);
    expect(w.runs("typecheck", w.sha)).toHaveLength(1);
    expect(w.runs("gitleaks", w.sha)).toHaveLength(1);
    // The lane just after its checks: at the review, with no round used.
    expect(fold(events.slice(0, toCheck.length + 1), rulesOf(w.target.config))).toMatchObject({ _tag: "Review", round: 0 });
  });

  it("p2: a check that always fails at the lane's commit runs there twice, each in a fresh installed copy, and the fix round gets the second output", async () => {
    const w = world([{ name: "test", head: "fail", main: "pass" }]);
    const { lane } = await runNext(w, toCheck);
    expect(w.runs("test", w.sha).map(({ copy, install }) => ({ copy, install }))).toEqual([
      { copy: "fresh", install: "installed" },
      { copy: "fresh", install: "installed" },
    ]);
    expect(fixOutput(lane)).toContain("test run 2 at head");
    expect(fixOutput(lane)).not.toContain("test run 1 at head");
  });

  it("p3: when the second run is stopped at the time limit, the fix round gets the first run's output", async () => {
    const w = world([{ name: "test", head: "fail hang", main: "pass" }], 5);
    const { lane } = await limitOnceHanging(w, () => runNext(w, toCheck));
    expect(w.runs("test", w.sha)).toHaveLength(2);
    expect(fixOutput(lane)).toContain("test run 1 at head");
    expect(fixOutput(lane)).not.toContain("test run 2 at head");
  });

  it("p4: a check that fails once and then passes on the default branch does not make main red", async () => {
    const w = world([{ name: "test", head: "fail", main: "fail pass" }]);
    const { lane, comments } = await runNext(w, toCheck);
    expect(lane._tag).toBe("Fix");
    expect(fixOutput(lane)).toContain("at head");
    expect(comments.join("\n")).not.toContain("main is already red");
    expect(w.runs("test", w.sha)).toHaveLength(2);
    expect(w.runs("test", w.main)).toHaveLength(2);
  });

  it("p5: in the local checks before a merge, a check that passes its second run leaves the verdict green and the later checks run", async () => {
    const w = world([
      { name: "test", head: "fail pass" },
      { name: "gitleaks", head: "pass" },
    ]);
    const run = await runLocal(w.root, PR, w.sha, w.target.config);
    expect(localAt([run], w.sha)).toBe("green");
    expect(w.runs("test", w.sha)).toHaveLength(2);
    expect(w.runs("gitleaks", w.sha)).toHaveLength(1);
  });

  it("p6: a check whose first run is stopped at the time limit does not run again, and the answer says so", async () => {
    const w = world([{ name: "test", head: "hang" }], 3);
    const result = await checkPr(w.root, PR, w.sha, w.target.config);
    expect(result).toMatchObject({ _tag: "Broken", why: expect.stringMatching(/test.*stopped.*\b3 ?s/) });
    expect(w.runs("test", w.sha)).toHaveLength(1);
    expect(w.runs("test", w.main)).toHaveLength(0);
  });

  it("p7: the comment on passed or failed checks names each check that needed a second run, and reads as before without one", async () => {
    const sha = "a".repeat(40);
    // Events as older lanes hold them.
    expect(commentOf({ _tag: "ChecksPassed", sha }, start)).toBe("**çırak** · Checks passed at aaaaaaa.");
    expect(commentOf({ _tag: "ChecksFailed", sha, output: "boom" }, start)).toBe(
      "**çırak** · Checks failed at aaaaaaa.\n\n<details><summary>output</summary>\n\n```\nboom\n```\n</details>",
    );
    const both: readonly [string, ...Array<string>] = ["typecheck", "test"];
    expect(commentOf({ _tag: "ChecksPassed", sha, retried: both }, start)).toContain(`${NEEDED}typecheck, test`);
    const failed = commentOf({ _tag: "ChecksFailed", sha, output: "boom", retried: both }, start);
    expect(failed).toContain(`${NEEDED}typecheck, test`);
    expect(failed).toContain("boom");

    // The same through `cirak next`: the names reach the comment that is posted.
    const passes = await runNext(world([{ name: "typecheck", head: "pass" }, { name: "test", head: "fail pass" }]), toCheck);
    const passed = passes.comments.find((c) => c.includes("Checks passed at"));
    expect(passed).toContain(`${NEEDED}test`);
    expect(passed).not.toContain("typecheck");
    const fails = await runNext(world([{ name: "typecheck", head: "fail pass" }, { name: "test", head: "fail", main: "pass" }]), toCheck);
    expect(fails.comments.find((c) => c.includes("Checks failed at"))).toContain(`${NEEDED}typecheck, test`);
    const clean = await runNext(world([{ name: "test", head: "pass" }]), toCheck);
    expect(clean.comments.find((c) => c.includes("Checks passed at"))).not.toContain(NEEDED.trim());
  });

  it("p8: a second run just before a merge, or in a check step that stops on a red main, is a warning that names the check and adds no field to the answer", async () => {
    const steady = world([{ name: "test", head: "pass" }]);
    const plain = await runNext(steady, toShip(steady.sha));
    const busy = world([{ name: "test", head: "fail pass" }]);
    const merged = await runNext(busy, toShip(busy.sha));
    expect(plain.merges).toBe(1);
    expect(merged.merges).toBe(1);
    expect(plain.warnings.join("\n")).not.toContain(NEEDED.trim());
    expect(merged.warnings.join("\n")).toContain(`${NEEDED}test`);
    expect(Object.keys(merged.answer).sort()).toEqual(Object.keys(plain.answer).sort());

    // With no checks set the step stops too, and nothing ran, so it shows a stop's usual fields.
    const unset = await runNext(world([]), toCheck);
    const red = await runNext(world([{ name: "test", head: "fail", main: "fail" }]), toCheck);
    expect(unset.lane._tag).toBe("Parked");
    expect(red.lane).toMatchObject({ _tag: "Parked", reason: expect.stringContaining("main is already red") });
    expect(red.warnings.join("\n")).toContain(`${NEEDED}test`);
    expect(Object.keys(red.answer).sort()).toEqual(Object.keys(unset.answer).sort());
  });
});
