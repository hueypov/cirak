import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { briefOf } from "./briefs.ts";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import { checkPlan, packIntake, type PlanForm, planPrompt, planTextOf } from "./intake.ts";
import { criteriaOf } from "./criteria.ts";
import { type Event, fold, type Lane } from "./lane.ts";
import { laneRef } from "./local.ts";
import { isRuleOf } from "./exam.ts";
import { Store, testLayer } from "./store.ts";
import { built, commentOf, next, start, type Target } from "./work.ts";

// A lane that continues from a branch (issue #181), where work-continue-branch.test.ts does not look. Git is real where
// it is used, with a bare origin; GitHub is a stand-in.

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 8;
const BRANCH = "ada/cirak-8";
const SHA = "a".repeat(40);
const config: Config = { ...defaults, prefix: "", github: "none", install: [], checks: [], ship: { ...defaults.ship, ask: true }, mutation: { ...defaults.mutation, on: false } };
const testsFirst = { ...rulesOf(config), testsFirst: true };

const continued: Event = { _tag: "Started", branch: BRANCH, from: { sha: SHA, pr: 7 } };
const triaged: Event = { _tag: "Triaged", doneWhen: ["posts work"] };
const exam = [{ path: "AGENTS.md", change: "say it", why: "it is a rule" }] as const;
const planned: Event = {
  _tag: "Planned",
  plan: "Finish the posts",
  properties: [{ id: "p1", when: "a post is made", result: "it is posted once", why: "else it posts twice", behavior: "new", code: [] }],
};
const approved: Event = { _tag: "PlanApproved" };

describe("the lane keeps what it continues", () => {
  const landed: ReadonlyArray<Event> = [
    { _tag: "ExamLanded", pr: 9, sha: SHA, files: ["AGENTS.md"] },
    { _tag: "ExamReviewed", sha: SHA },
  ];
  const withRules: Event = { ...planned, exam };
  const paths: ReadonlyArray<readonly [string, ReadonlyArray<Event>]> = [
    ["after a question", [continued, { _tag: "Asked", question: "Which?" }, { _tag: "Answered", answer: "this" }, triaged, planned, approved]],
    ["after a new plan", [continued, triaged, planned, { _tag: "PlanChangesAsked", note: "smaller" }, planned, approved]],
    ["after its rule changes", [continued, triaged, withRules, approved, ...landed, { _tag: "ExamApproved" }, { _tag: "ExamMerged", sha: SHA }]],
    ["after a new plan in place of its rule changes", [continued, triaged, withRules, approved, ...landed, { _tag: "PlanChangesAsked", note: "none" }, planned, approved]],
  ];
  it.each(paths)("%s, its first build starts from that work, with no test writer", (_, events) => {
    expect(fold(events, testsFirst)).toMatchObject({ _tag: "Build", task: 0, brief: { continues: { branch: BRANCH, sha: SHA, pr: 7 } } });
  });
  it("a lane that starts fresh on a branch of its own still gets its tests first", () => {
    expect(fold([{ _tag: "Started", branch: "cirak-8-2" }, triaged, planned, approved], testsFirst)._tag).toBe("Tests");
  });
});

it("the builder is told where its copy starts, to merge first, and to write the missing tests", () => {
  const lane = fold([continued, triaged, planned, approved], testsFirst) as Extract<Lane, { _tag: "Build" }>;
  const text = briefOf(lane, repo, ISSUE, { title: "Posts", body: "", open: true, url: "https://github.com/acme/web/issues/8" } as never, config, []);
  expect(text).toContain(`Your copy has the commits of \`${BRANCH}\``);
  expect(text).toContain("First run `git merge refs/cirak/base`");
  expect(text).toContain("Write the tests that are missing");
  expect(text).not.toContain("Your copy is at the default branch's tip");
});

it("a comment says the work goes on the PR that is there, not that one is opened", () => {
  const lane = fold([continued, triaged, planned, approved], testsFirst);
  expect(commentOf({ _tag: "Published", pr: 7 }, lane)).toContain("pushed to #7");
  expect(commentOf({ _tag: "Published", pr: 21 }, lane)).toContain("opened #21");
  expect(commentOf({ _tag: "Built" }, lane)).toContain("it goes on #7 once both pass");
});

describe("a plan for a lane that continues", () => {
  const criteria = criteriaOf(["posts work"]);
  const form = (path: string, isNew: boolean): PlanForm => ({
    size: { small: false, why: "it is big" },
    plan: "Finish it",
    files: [{ path, new: isNew }],
    covers: [{ criterion: "c1", by: "the code" }],
    properties: [{ when: "a", result: "b", why: "c", behavior: "new", code: [] }],
    noTestsWhy: null,
    api: null,
    exam: [],
    doneWhen: [{ id: "c1", text: "posts work" }],
    tasks: [{ title: "all", criteria: ["c1"], files: [path] }],
  });
  const on = ["drafts.ts", ".kalfa/decisions/0007-drafts.md"];
  const view = { exists: (p: string) => p === "main.ts", isRule: isRuleOf([]), continues: { branch: BRANCH, has: (p: string) => on.includes(p) } };
  it("counts a file that only the branch has as existing", () => {
    expect(checkPlan(form("drafts.ts", false), criteria, view)).toEqual([]);
    expect(checkPlan(form("main.ts", false), criteria, view)).toEqual([]);
    expect(checkPlan(form("drafts.ts", true), criteria, view)).toEqual([`drafts.ts is marked new, but it is already on the default branch or ${BRANCH}.`]);
  });
  it("lets the builder change the record that the branch added", () => {
    expect(checkPlan(form(on[1]!, false), criteria, view)).toEqual([]);
  });
  it("does not say that its tests are written before the build", () => {
    expect(planTextOf(form("drafts.ts", false), criteria, true)).not.toContain("written before the build");
    expect(planTextOf(form("drafts.ts", false), criteria)).toContain("written before the build");
  });
});

describe("with real git", { timeout: 60_000 }, () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cirak-continue-edges-"));
    vi.stubEnv("CIRAK_HOME", join(dir, "cirak-home"));
    vi.stubEnv("HOME", join(dir, "home"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  const sh = (cwd: string, ...args: ReadonlyArray<string>) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const commit = (at: string, file: string, message = file) => {
    writeFileSync(join(at, file), message);
    sh(at, "add", "-A");
    sh(at, "commit", "-q", "-m", message);
    return sh(at, "rev-parse", "HEAD");
  };

  /** Main moved on after the branch's one commit. */
  const world = () => {
    const origin = join(dir, "origin.git");
    const root = join(dir, "root");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    execFileSync("git", ["clone", "-q", origin, root], { stdio: "ignore" });
    for (const [key, value] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"]]) sh(root, "config", key!, value!);
    sh(root, "checkout", "-q", "-B", "main");
    commit(root, "main.ts");
    sh(root, "push", "-q", "origin", "main");
    sh(root, "checkout", "-q", "--detach");
    const old = commit(root, "drafts.ts", "Add drafts\n\nKept on disk.");
    sh(root, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
    sh(root, "checkout", "-q", "main");
    commit(root, "moved.ts");
    sh(root, "push", "-q", "origin", "main");
    const target: Target = { repo, issue: ISSUE, root, config };
    const copy = () => {
      const at = join(dir, "copy");
      sh(root, "worktree", "add", "-q", "--detach", at, old);
      sh(at, "merge", "-q", "--no-edit", "main");
      return at;
    };
    return { origin, root, old, target, copy };
  };

  const edits: Array<readonly [number, string]> = [];
  const run = <A>(w: ReturnType<typeof world>, use: Effect.Effect<A, unknown, Store | Forge>): Promise<A> => {
    edits.length = 0;
    const forge = Forge.of({
      login: () => Effect.succeed("bora"),
      defaultBranch: () => Effect.succeed("main"),
      issue: () => Effect.succeed({ title: "Posts", body: "", open: true, url: "https://github.com/acme/web/issues/8", comments: [] }),
      assignees: () => Effect.succeed(["bora"]),
      assign: () => Effect.void,
      unassign: () => Effect.void,
      comment: () => Effect.succeed({ url: "https://github.com/acme/web/issues/8#issuecomment-1" }),
      setLabel: () => Effect.void,
      branches: () => Effect.succeed([{ name: BRANCH, sha: w.old }]),
      prFor: () => Effect.succeed(7),
      editPr: (_: Repo, n: number, body: string) => Effect.sync(() => void edits.push([n, body])),
      pr: () => Effect.sync(() => ({ url: "u", head: sh(w.origin, "rev-parse", BRANCH), branch: BRANCH, state: "open", merged: null })),
    } as unknown as Forge["Service"]);
    return Effect.runPromise(
      use.pipe(Effect.provideService(Forge, forge), Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})])))) as Effect.Effect<A, unknown>,
    );
  };
  const rules = rulesOf(config);
  const keep = (events: ReadonlyArray<Event>) =>
    Effect.gen(function* () {
      const store = yield* Store;
      for (const event of events) yield* store.append(repo, ISSUE, yield* store.read(repo, ISSUE, rules), event, rules);
    });
  const begin = (t: Target) => start(t, "op", { operator: false, issue: null, work: { continue: BRANCH } });
  const report = { summary: "Finished the posts", deviations: [], notes: [] } as unknown as Parameters<typeof built>[2];

  it("shows the whole message of each commit, and the files of both sides", () => {
    const w = world();
    const pack = packIntake(w.root, { title: "Posts", body: "", number: ISSUE } as never, [], { branch: BRANCH, sha: w.old, pr: null });
    expect(pack.work).toMatchObject({ files: ["drafts.ts"], moreCommits: 0, moreFiles: 0 });
    expect(pack.work!.commits).toEqual([expect.stringMatching(/^[0-9a-f]+ Add drafts\n\nKept on disk\.$/)]);
    expect([...pack.paths].sort()).toEqual(["drafts.ts", "main.ts", "moved.ts"]);
    expect(planPrompt(pack, criteriaOf(["posts work"]), null)).toContain(`at ${w.old}, the last commit of \`${BRANCH}\``);
  });

  it("a first builder that only merged the default branch in asks the owner, and that merge is saved", async () => {
    const w = world();
    const at = w.copy();
    const lane = await run(w, Effect.gen(function* () {
      yield* begin(w.target);
      yield* keep([triaged, { _tag: "Planned", plan: "Finish" }, approved]);
      return yield* built(w.target, at, report);
    }));
    expect(lane).toMatchObject({ _tag: "Parked", goOn: true });
    expect(sh(w.root, "rev-parse", laneRef(ISSUE))).toBe(sh(at, "rev-parse", "HEAD"));
  });

  it("the PR that was there gets the new summary as its text", async () => {
    const w = world();
    const at = w.copy();
    commit(at, "built.ts");
    await run(w, Effect.gen(function* () {
      yield* begin(w.target);
      yield* keep([triaged, { _tag: "Planned", plan: "Finish" }, approved]);
      yield* built(w.target, at, report);
      const sha = sh(at, "rev-parse", "HEAD");
      yield* keep([{ _tag: "ChecksPassed", sha }, { _tag: "ReviewPassed", sha }]);
      yield* Effect.exit(next(w.target) as Effect.Effect<unknown, unknown, Store | Forge>);
    }));
    expect(edits).toEqual([[7, expect.stringContaining("Finished the posts")]]);
  });

  it("a restart that continues keeps the closed lane's own commits, and starts at the branch's", async () => {
    const w = world();
    const mine = commit(w.root, "mine.ts");
    sh(w.root, "update-ref", laneRef(ISSUE), mine);
    await run(w, Effect.gen(function* () {
      yield* keep([triaged, { _tag: "ClosedByOwner", why: "later", keepIssue: true }]);
      yield* begin(w.target);
    }));
    expect(sh(w.root, "rev-parse", `refs/cirak/closed/${ISSUE}/1`)).toBe(mine);
    expect(sh(w.root, "rev-parse", laneRef(ISSUE))).toBe(w.old);
  });
});
