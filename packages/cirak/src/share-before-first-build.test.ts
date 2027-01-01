import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { saveLane } from "./local.ts";
import { share } from "./share.ts";
import { Store, testLayer } from "./store.ts";

// When a lane has something to share (issue #204). Git and the secret check are real, with a bare origin. The repo is
// private, and the lane's saved ref holds one commit that is not on main.

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 8;
const BRANCH = "cirak-8";
const RULE_FILE = "AGENTS.md";

let dir = "";
let origin = "";
let root = "";

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (file: string): string => {
  writeFileSync(join(root, file), file);
  sh(root, "add", "-A");
  sh(root, "commit", "-q", "-m", file);
  return sh(root, "rev-parse", "HEAD");
};
/** Saves a commit with `file`, on top of main, as the lane's. */
const save = (file: string): string => {
  sh(root, "checkout", "-q", "--detach", "main");
  const sha = commit(file);
  sh(root, "checkout", "-q", "main");
  saveLane(root, { issue: ISSUE, branch: BRANCH, published: false }, sha);
  return sha;
};
/** Every branch on origin but main, with its commit. */
const shared = (): ReadonlyArray<string> =>
  sh(origin, "for-each-ref", "--format=%(refname:strip=2) %(objectname)", "refs/heads")
    .split("\n")
    .filter((line) => !line.startsWith("main "));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-share-early-"));
  vi.stubEnv("HOME", join(dir, "home"));
  vi.stubEnv("CIRAK_HOME", join(dir, "cirak-home"));
  origin = join(dir, "origin.git");
  root = join(dir, "ada");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  sh(root, "remote", "add", "origin", origin);
  for (const [key, value] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"]] as const) sh(root, "config", key, value);
  commit("main.txt");
  sh(root, "push", "-q", "origin", "main");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** The repo has a test command, so a plan with Properties gets its tests first. */
const config: Config = {
  ...defaults,
  prefix: "",
  github: "none",
  install: [],
  checks: [{ name: "gitleaks", run: ["true"] }],
  tests: { ...defaults.tests, run: ["true"] },
  mutation: { ...defaults.mutation, on: false },
};

/** Ada, who has the issue, shares a new lane that holds `events`. */
const adaShares = (events: ReadonlyArray<Event>): Promise<{ readonly step: string; readonly said: string }> => {
  const forge = Forge.of({
    login: () => Effect.succeed("ada"),
    assignees: () => Effect.succeed(["ada"]),
    issueEnd: () => Effect.succeed({ open: true, merged: null }),
    isPublic: () => Effect.succeed(false),
  } as unknown as Forge["Service"]);
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      const rules = rulesOf(config);
      for (const event of events) yield* store.append(repo, ISSUE, yield* store.read(repo, ISSUE, rules), event, rules);
      const step = (yield* store.read(repo, ISSUE, rules)).lane._tag;
      const got = yield* share({ repo, issue: ISSUE, root, config }, false).pipe(Effect.result);
      return { step, said: got._tag === "Success" ? got.success.said : `refused: ${got.failure.message}` };
    }).pipe(
      Effect.provideService(Forge, forge),
      Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
    ) as Effect.Effect<{ readonly step: string; readonly said: string }, unknown>,
  );
};

const triaged: Event = { _tag: "Triaged", doneWhen: ["it works"] };
const approved: Event = { _tag: "PlanApproved" };
const stuck: Event = { _tag: "Stuck", reason: "stopped" };
const closed: Event = { _tag: "ClosedByOwner", why: "stopping", keepIssue: true };

describe("cirak share, before and at the first saved work", { timeout: 120_000 }, () => {
  it("p1: a lane with only a rule-change commit is refused at every rule-change step and at its first build, also once parked or closed there", async () => {
    const rule = save(RULE_FILE);
    const exam: ReadonlyArray<Event> = [
      triaged,
      { _tag: "Planned", plan: "Do the work", exam: [{ path: RULE_FILE, change: "say it", why: "it is a rule" }] },
      approved,
    ];
    const landed: ReadonlyArray<Event> = [...exam, { _tag: "ExamLanded", pr: 9, sha: rule, files: [RULE_FILE] }];
    const reviewed: ReadonlyArray<Event> = [...landed, { _tag: "ExamReviewed", sha: rule }];
    const yes: ReadonlyArray<Event> = [...reviewed, { _tag: "ExamApproved" }];
    const steps: ReadonlyArray<readonly [string, ReadonlyArray<Event>]> = [
      ["Exam", exam],
      ["ExamReview", landed],
      ["AwaitExamOk", reviewed],
      ["ExamMerge", yes],
      ["Build", [...yes, { _tag: "ExamMerged", sha: rule }]],
    ];
    const ends: ReadonlyArray<readonly [string | null, ReadonlyArray<Event>]> = [
      [null, []],
      ["Parked", [stuck]],
      ["Closed", [closed]],
      ["Closed", [stuck, closed]],
    ];
    for (const [step, events] of steps)
      for (const [end, more] of ends) {
        const label = `${step}, then ${more.map((e) => e._tag).join(" and ") || "nothing"}`;
        const got = await adaShares([...events, ...more]);
        expect(got.step, label).toBe(end ?? step);
        expect(got.said, label).toMatch(/^refused: /);
        expect(got.said, label).not.toMatch(/[\r\n]/);
        // It says that neither a build nor settled tests are saved.
        expect(got.said, label).toMatch(/\bno\b.*\bbuild\b/i);
        expect(got.said, label).toMatch(/\btests\b/i);
        expect(got.said, label).toMatch(/\bsaved\b/i);
        expect(shared(), label).toEqual([]);
      }
  });

  it("p2: settled first tests are pushed to the lane's branch before the first build is saved", async () => {
    const tests = save("work.test.txt");
    const planned: Event = {
      _tag: "Planned",
      plan: "Do the work",
      properties: [{ id: "p1", when: "it runs", result: "it works", why: "else it is broken", behavior: "new", code: [] }],
    };
    const written = { _tag: "TestsWritten", sha: tests, files: ["work.test.txt"] } as const;
    const settled: ReadonlyArray<readonly [string, ReadonlyArray<Event>]> = [
      ["no surprise", [{ ...written, checked: [{ property: "p1", result: "red" }] }]],
      [
        "the owner took the surprise",
        [{ ...written, checked: [{ property: "p1", result: "green" }], found: [{ property: "p1", for: "already_passes" }] }, { _tag: "TestsOk" }],
      ],
    ];
    for (const [label, events] of settled) {
      const got = await adaShares([triaged, planned, approved, ...events]);
      expect(got.step, label).toBe("Build");
      expect(shared(), `${label}: ${got.said}`).toEqual([`${BRANCH} ${tests}`]);
      sh(origin, "update-ref", "-d", `refs/heads/${BRANCH}`);
    }
  });
});
