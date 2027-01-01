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
import { laneRef, saveLane } from "./local.ts";
import { share } from "./share.ts";
import { Store, testLayer } from "./store.ts";

// What share.test.ts leaves out of `cirak share` (issue #181): ended lanes, nothing to share, a branch that moved, an
// issue taken while the check runs, and a GitHub that does not answer. Git and the checks are real, with a bare origin.

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 8;
const BRANCH = "cirak-8";

let dir = "";
let origin = "";
let root = "";
let main = "";
let saved = "";

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (file: string): string => {
  writeFileSync(join(root, file), file);
  sh(root, "add", "-A");
  sh(root, "commit", "-q", "-m", file);
  return sh(root, "rev-parse", "HEAD");
};
/** The branch's commit on origin, or null. */
const shared = () => sh(origin, "for-each-ref", "--format=%(objectname)", `refs/heads/${BRANCH}`) || null;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-share-edges-"));
  vi.stubEnv("HOME", join(dir, "home"));
  vi.stubEnv("CIRAK_HOME", join(dir, "cirak-home"));
  origin = join(dir, "origin.git");
  root = join(dir, "ada");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  sh(root, "remote", "add", "origin", origin);
  for (const [key, value] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"]] as const) sh(root, "config", key, value);
  main = commit("main.txt");
  sh(root, "push", "-q", "origin", "main");
  sh(root, "checkout", "-q", "--detach");
  saved = commit("work.txt");
  sh(root, "checkout", "-q", "main");
  saveLane(root, { issue: ISSUE, branch: BRANCH, published: false }, saved);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const checked = (run: ReadonlyArray<string>, name = "gitleaks"): Config => ({
  ...defaults,
  prefix: "",
  github: "none",
  install: [],
  checks: [{ name, run: [...run] }],
  tests: { ...defaults.tests, run: ["true"] },
  mutation: { ...defaults.mutation, on: false },
});

const PLANNED: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["it works"] },
  { _tag: "Planned", plan: "Do the work" },
  { _tag: "PlanApproved" },
];
const BUILT: ReadonlyArray<Event> = [...PLANNED, { _tag: "Built", summary: "Did the work" }];
const closed = (keepIssue: boolean): Event => ({ _tag: "ClosedByOwner", why: "stopping", keepIssue });
/** The lane waits on the tests written first. */
const testsWait = (): ReadonlyArray<Event> => [
  PLANNED[0]!,
  { _tag: "Planned", plan: "Do the work", properties: [{ id: "p1", when: "it runs", result: "it works", why: "else it is broken", behavior: "new", code: [] }] },
  PLANNED[2]!,
  { _tag: "TestsWritten", sha: saved, files: ["work.txt"], checked: [{ property: "p1", result: "green" }], found: [{ property: "p1", for: "already_passes" }] },
];

const down = new ForgeError({ operation: "github", why: "GitHub failed (502)" });

/** Ada shares, `times` in a row, a lane that holds `events`. `assigned`: who GitHub names at each read, the last one from then on. */
const adaShares = ({
  events = BUILT,
  used = checked(["true"]),
  assigned = [["ada"]],
  isPublic = Effect.succeed(false),
  times = 1,
}: {
  readonly events?: ReadonlyArray<Event>;
  readonly used?: Config;
  readonly assigned?: ReadonlyArray<ReadonlyArray<string> | ForgeError>;
  readonly isPublic?: Effect.Effect<boolean, ForgeError>;
  readonly times?: number;
} = {}) => {
  let reads = 0;
  const forge = Forge.of({
    login: () => Effect.succeed("ada"),
    assignees: () =>
      Effect.suspend(() => {
        const now = assigned[Math.min(reads++, assigned.length - 1)]!;
        return now instanceof ForgeError ? Effect.fail(now) : Effect.succeed(now);
      }),
    issueEnd: () => Effect.succeed({ open: true, merged: null }),
    isPublic: () => isPublic,
  } as unknown as Forge["Service"]);
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      const rules = rulesOf(used);
      for (const event of events) yield* store.append(repo, ISSUE, yield* store.read(repo, ISSUE, rules), event, rules);
      const all: Array<string> = [];
      for (let i = 0; i < times; i++) {
        const got = yield* share({ repo, issue: ISSUE, root, config: used }, false).pipe(Effect.result);
        all.push(got._tag === "Success" ? got.success.said : `refused: ${got.failure.message}`);
      }
      return all.at(-1)!;
    }).pipe(
      Effect.provideService(Forge, forge),
      Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
    ) as Effect.Effect<string, unknown>,
  );
};

describe("cirak share, at the edges", { timeout: 60_000 }, () => {
  it("shares a lane closed with --keep-issue while nobody has the issue", async () => {
    expect(await adaShares({ events: [...BUILT, closed(true)], assigned: [[]] })).toContain(BRANCH);
    expect(shared()).toBe(saved);
  });

  it("refuses a lane closed for good", async () => {
    expect(await adaShares({ events: [...BUILT, closed(false)] })).toMatch(/^refused: .*ended/);
    expect(shared()).toBeNull();
  });

  it("refuses when nothing is saved", async () => {
    sh(root, "update-ref", "-d", laneRef(ISSUE));
    expect(await adaShares({ events: PLANNED })).toMatch(/^refused: .*no saved commits/);
    expect(shared()).toBeNull();
  });

  it("refuses while the first tests are open, also once the lane parked or closed there", async () => {
    for (const end of [{ _tag: "Stuck", reason: "stopped" } satisfies Event, closed(true)])
      expect(await adaShares({ events: [...testsWait(), end] }), end._tag).toMatch(/^refused: .*tests/);
    expect(shared()).toBeNull();
  });

  it("warns as for a public repo when GitHub does not say whether it is one", async () => {
    expect(await adaShares({ isPublic: Effect.fail(down) })).toContain(`cirak share --issue ${ISSUE} --public`);
    expect(shared()).toBeNull();
  });

  it("refuses when someone takes the issue while the secret check runs", async () => {
    expect(await adaShares({ assigned: [["ada"], ["bora"]] })).toMatch(/^refused: .*@bora/);
    expect(shared()).toBeNull();
  });

  it("refuses when GitHub cannot say who has the issue", async () => {
    expect(await adaShares({ assigned: [down] })).toMatch(/^refused: .*502/);
    expect(shared()).toBeNull();
  });

  it("refuses when the branch has someone else's commit, which stays", async () => {
    sh(root, "checkout", "-q", "--detach", main);
    const theirs = commit("theirs.txt");
    sh(root, "push", "-q", "origin", `${theirs}:refs/heads/${BRANCH}`);
    expect(await adaShares()).toMatch(/^refused: .*never overwrites/);
    expect(shared()).toBe(theirs);
  });

  it("says there is nothing new when the same commits are shared again", async () => {
    expect(await adaShares({ times: 2 })).toMatch(/^refused: .*GitHub does not have/);
    expect(shared()).toBe(saved);
  });

  it("takes a check that has gitleaks only in its command, and runs it without the owner's token", async () => {
    vi.stubEnv("GITHUB_TOKEN", "not-a-real-token");
    expect(await adaShares({ used: checked(["sh", "-c", 'test -z "$GITHUB_TOKEN" # gitleaks'], "secrets") })).toMatch(/^Pushed 1 commit /);
    expect(shared()).toBe(saved);
  });

  it("refuses in one line when the check cannot run", async () => {
    const said = await adaShares({ used: { ...checked(["true"]), install: ["sh", "-c", "echo one; echo two; exit 1"] } });
    expect(said).toMatch(/^refused: .*could not run/);
    expect(said).not.toContain("\n");
    expect(shared()).toBeNull();
  });
});
