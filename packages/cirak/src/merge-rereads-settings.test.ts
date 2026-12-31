import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { afterEach, describe, expect, it, vi } from "vitest";

// The merge uses the settings on the default branch at that moment (issue #164). The `cirak next` command, git, the
// store and the checks are real, and each test runs `cirak next` once. GitHub and the reviewer are stand-ins, and
// origin is a bare folder on this machine. A teammate's push lands while that one command runs.

type PrNow = { readonly head: string; readonly branch: string; readonly state: "open"; readonly merged: null; readonly url: string };

const hub = vi.hoisted(() => {
  const unset = (): never => {
    throw new Error("no world in this test");
  };
  return {
    pr: unset as () => PrNow,
    /** GitHub is asked for its checks: the merge step is in its wait. */
    asked: unset as () => void,
    merge: unset as (ready: { readonly pr: number; readonly sha: string }) => string,
  };
});

vi.mock("./forge.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./forge.ts")>();
  const { Effect: E, Layer } = await import("effect");
  const no = () => E.die("not used in this test");
  const issue = "https://github.com/acme/web/issues/8";
  const fake = {
    canonical: (r: unknown) => E.succeed(r),
    login: () => E.succeed("ada"),
    reviews: () => E.succeed([]),
    openPr: no,
    issues: no,
    checkRuns: () => E.succeed([]),
    postStatus: () => E.void,
    defaultBranch: () => E.succeed("main"),
    prFor: () => E.succeed(7),
    issue: () => E.succeed({ title: "Post once", body: "posts once", open: true, url: issue }),
    comment: () => E.succeed({ url: `${issue}#issuecomment-1` }),
    setLabel: () => E.void,
    closeIssue: () => E.void,
    pr: () => E.sync(() => hub.pr()),
    githubChecks: () =>
      E.sync(() => {
        hub.asked();
        return { complete: true, contexts: [{ name: "suite", kind: "check", required: true, state: "green" }] };
      }),
    merge: (_repo: unknown, ready: { readonly pr: number; readonly sha: string }) => E.sync(() => hub.merge(ready)),
  };
  return { ...actual, layer: Layer.succeed(actual.Forge, fake as never) };
});

// The reviewer passes the one line it judges.
vi.mock("./lean.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lean.ts")>();
  const { Effect: E, Layer } = await import("effect");
  const form = {
    rows: [{ id: "c1", grade: "pass", where: [{ file: "src/posts.ts", first: 1, last: 1 }], says: "read the changed line", limit: null }],
    findings: [],
    skipped: [],
    gaps: [],
  };
  const fake = {
    run: () => E.succeed({ session: "s1", form, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 }),
  };
  return { ...actual, layer: Layer.succeed(actual.Lean, fake as never) };
});

// No test reads this machine's own Claude logs.
vi.mock("./logs.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./logs.ts")>()),
  childSpends: () => [],
}));

import { command } from "./command.ts";
import { defaults, rulesOf } from "./config.ts";
import { failureLine } from "./failure.ts";
import type { Event } from "./lane.ts";
import * as StoreLive from "./store.ts";

const repo = { owner: "acme", name: "web" };
const ISSUE = 8;
const PR = 7;
const FILE = "src/posts.ts";

const made: Array<string> = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * One command of the project: it logs its label and the commit, outside the copies. The first `test` pushes the
 * teammate's commit when one is set to land then. `strict` passes on the default branch's file and fails on the PR's.
 */
const SCRIPT = `echo "$2 $(git rev-parse HEAD)" >> "$1/log"
if [ "$2" = test ] && mv "$1/land-in-check" "$1/landed" 2>/dev/null; then
  git -C "$1/mate" push -q origin main || exit 1
fi
if [ "$3" = strict ] && grep -q "=> 1" src/posts.ts; then exit 1; fi
exit 0
`;

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const identify = (at: string) => {
  sh(at, "config", "user.email", "t@t");
  sh(at, "config", "user.name", "t");
  sh(at, "config", "commit.gpgsign", "false");
};

const commit = (at: string, files: Readonly<Record<string, string>>): string => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), text);
  }
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", "posts");
  return sh(at, "rev-parse", "HEAD");
};

/** `label`: what its command logs, the check's name when left out. Another label is another command. */
type Check = { readonly name: string; readonly label?: string; readonly does?: "pass" | "strict" };
type Settings = { readonly checks: ReadonlyArray<Check>; readonly install?: string; readonly exam?: ReadonlyArray<string> };
const TEST: Check = { name: "test" };
const LINT: Check = { name: "lint" };

type Ran = { readonly label: string; readonly commit: string };
type Merge = { readonly pr: number; readonly sha: string; readonly before: ReadonlyArray<Ran> };
/**
 * When the teammate's commit lands. `check`: during the first `test`. `pr`: when GitHub is first asked for the PR, after
 * the command read its settings. `wait`: when GitHub is first asked for its checks, after the merge step's fetch.
 */
type Moment = "check" | "pr" | "wait";
type Landing = { readonly at: Moment; readonly files: Readonly<Record<string, string>> };

/** A project whose lane has PR 7 open, with one commit: the work's PR at its Check step, or the approved rule changes'. */
const world = (kind: "work" | "rules", start: Settings) => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-merge-rereads-"));
  made.push(dir);
  mkdirSync(join(dir, "owner"));
  vi.stubEnv("HOME", join(dir, "owner"));
  vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
  vi.stubEnv("CIRAK_HOME", join(dir, "cirak"));

  const script = join(dir, "command.sh");
  writeFileSync(script, SCRIPT);
  writeFileSync(join(dir, "log"), "");
  const run = (label: string, does: "pass" | "strict" = "pass") => ["sh", script, dir, label, does];
  const toml = ({ checks, install = "install", exam = [] }: Settings): string =>
    [
      "[checks]",
      'github = "every"',
      "within = 60",
      `install = ${JSON.stringify(run(install))}`,
      ...checks.flatMap(({ name, label = name, does }) => ["", "[[checks.run]]", `name = ${JSON.stringify(name)}`, `run = ${JSON.stringify(run(label, does))}`]),
      "",
      "[exam]",
      `paths = ${JSON.stringify(exam)}`,
      "",
    ].join("\n");

  // The origin's path names github.com/acme/web, so the folder reads as that repo.
  const origin = join(dir, "github.com", "acme", "web.git");
  const mate = join(dir, "mate");
  const root = join(dir, "root");
  mkdirSync(dirname(origin), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", mate]);
  identify(mate);
  sh(mate, "remote", "add", "origin", origin);
  commit(mate, { [FILE]: "export const post = () => 0;\n", ".cirak.toml": toml(start) });
  sh(mate, "push", "-q", "origin", "main");

  const branch = kind === "work" ? `cirak-${ISSUE}` : `cirak-${ISSUE}-rules`;
  sh(mate, "checkout", "-q", "-b", branch);
  const sha = commit(mate, { [FILE]: "export const post = () => 1;\n" });
  sh(mate, "push", "-q", "origin", branch);
  sh(mate, "checkout", "-q", "main");
  // As GitHub does, the PR's own ref follows its branch.
  sh(origin, "symbolic-ref", `refs/pull/${PR}/head`, `refs/heads/${branch}`);

  // The owner's folder has every commit so far.
  execFileSync("git", ["clone", "-q", origin, root], { stdio: "ignore" });
  identify(root);
  vi.spyOn(process, "cwd").mockReturnValue(root);
  vi.spyOn(console, "log").mockImplementation(() => {});

  const triaged: Event = { _tag: "Triaged", doneWhen: ["posts once"] };
  const events: ReadonlyArray<Event> =
    kind === "work"
      ? [triaged, { _tag: "Planned", plan: "Post once" }, { _tag: "PlanApproved" }, { _tag: "Built", pr: PR }]
      : [
          triaged,
          { _tag: "Planned", plan: "Post once", exam: [{ path: FILE, change: "post one time", why: "the owner asked" }] },
          { _tag: "PlanApproved" },
          { _tag: "ExamLanded", pr: PR, sha, files: [FILE] },
          {
            _tag: "ExamReviewed",
            sha,
            clean: true,
            covered: {
              install: run(start.install ?? "install"),
              checks: start.checks.map(({ name, label = name, does }) => ({ name, run: run(label, does) })),
            },
          },
          { _tag: "ExamApproved" },
        ];

  const ran = (): ReadonlyArray<Ran> =>
    readFileSync(join(dir, "log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [label, at] = line.split(" ");
        return { label: label!, commit: at! };
      });

  const inStore = <A>(use: (store: StoreLive.Store["Service"]) => Effect.Effect<A, unknown>): Promise<A> =>
    Effect.runPromise(StoreLive.Store.pipe(Effect.flatMap(use), Effect.provide(StoreLive.layer)) as Effect.Effect<A>);

  /** Runs the real `cirak next` once, while `landing` lands on the default branch. */
  const next = async (landing: Landing | null) => {
    const landed = landing === null ? null : commit(mate, landing.files);
    if (landing?.at === "check") writeFileSync(join(dir, "land-in-check"), "");
    let waiting = landing?.at ?? null;
    const land = (now: Moment) => {
      if (waiting !== now) return;
      waiting = null;
      sh(mate, "push", "-q", "origin", "main");
    };
    const merges: Array<Merge> = [];
    hub.pr = () => {
      land("pr");
      return { head: sh(origin, "rev-parse", `refs/heads/${branch}`), branch, state: "open", merged: null, url: `https://github.com/acme/web/pull/${PR}` };
    };
    hub.asked = () => land("wait");
    hub.merge = (ready) => {
      merges.push({ pr: ready.pr, sha: ready.sha, before: ran() });
      return "c".repeat(40);
    };

    const rules = rulesOf(defaults);
    await inStore((store) =>
      Effect.gen(function* () {
        let kept = yield* store.read(repo, ISSUE, rules);
        for (const event of events) kept = yield* store.append(repo, ISSUE, kept, event, rules);
      }),
    );
    const refused = await Effect.runPromise(
      (Command.runWith(command, { version: "0.0.0" })(["next", "--issue", String(ISSUE)]) as Effect.Effect<void, unknown, never>).pipe(
        Effect.as(null),
        Effect.catchCause((cause) => Effect.succeed(failureLine(cause))),
        Effect.provide(NodeServices.layer),
      ) as Effect.Effect<string | null>,
    );
    // The story: the command itself went through, and the teammate's commit is on the default branch.
    expect(refused).toBeNull();
    if (landed !== null) expect(sh(origin, "rev-parse", "refs/heads/main")).toBe(landed);
    const { lane } = await inStore((store) => store.read(repo, ISSUE, rules));
    return { lane, merges, landed, head: sh(origin, "rev-parse", `refs/heads/${branch}`) };
  };

  /** Is commit `older` in the history of `newer`. */
  const holds = (newer: string, older: string) => sh(origin, "merge-base", older, newer) === older;
  return { sha, toml, ran, next, holds };
};

const labelsAt = (ran: ReadonlyArray<Ran>, sha: string) => ran.filter((r) => r.commit === sha).map((r) => r.label);
const mergedOf = (merges: ReadonlyArray<Merge>) => merges.map(({ pr, sha }) => ({ pr, sha }));

/** Settings that do not load: one key çırak does not know, and one text that is not TOML. */
const UNKNOWN_KEY = "[checks]\nbrandnew = 1\n";
const NOT_TOML = "[checks\n";

describe("the merge uses the settings on the default branch at that moment", { timeout: 120_000 }, () => {
  it("p1: a check that lands during the Check step runs at the PR's final commit before the PR merges in that run", async () => {
    const w = world("work", { checks: [TEST] });
    const { lane, merges, landed, head } = await w.next({ at: "check", files: { ".cirak.toml": w.toml({ checks: [TEST, LINT] }) } });
    expect(mergedOf(merges)).toEqual([{ pr: PR, sha: head }]);
    expect(w.holds(head, landed!)).toBe(true);
    expect(labelsAt(merges[0]!.before, head)).toEqual(expect.arrayContaining(["test", "lint"]));
    expect(lane._tag).toBe("Done");
  });

  it("p2: a check that lands during the Check step and fails at the PR's commit keeps the PR from merging", async () => {
    const w = world("work", { checks: [TEST] });
    const { lane, merges, head } = await w.next({
      at: "check",
      files: { ".cirak.toml": w.toml({ checks: [TEST, { ...LINT, does: "strict" }] }) },
    });
    expect(merges).toEqual([]);
    expect(lane._tag).not.toBe("Done");
    // It is the new check that holds the merge back.
    expect(labelsAt(w.ran(), head)).toContain("lint");
  });

  it("p3: a check command or install command that changes during the Check step runs at the PR's final commit before the merge", async () => {
    const changes: ReadonlyArray<{ readonly what: string; readonly to: Settings; readonly runs: string }> = [
      { what: "check command", to: { checks: [{ name: "test", label: "test-new" }] }, runs: "test-new" },
      { what: "install command", to: { checks: [TEST], install: "install-new" }, runs: "install-new" },
    ];
    for (const { what, to, runs } of changes) {
      const w = world("work", { checks: [TEST] });
      const { merges, head } = await w.next({ at: "check", files: { ".cirak.toml": w.toml(to) } });
      expect(mergedOf(merges), what).toEqual([{ pr: PR, sha: head }]);
      expect(labelsAt(merges[0]!.before, head), what).toContain(runs);
    }
  });

  it("p4: a check that lands while the merge step waits for GitHub runs at a PR commit that holds the new default branch before the merge", async () => {
    const w = world("work", { checks: [TEST] });
    const { merges, landed, head } = await w.next({ at: "wait", files: { ".cirak.toml": w.toml({ checks: [TEST, LINT] }) } });
    expect(mergedOf(merges)).toEqual([{ pr: PR, sha: head }]);
    expect(w.holds(head, landed!)).toBe(true);
    expect(labelsAt(merges[0]!.before, head)).toContain("lint");
  });

  it("p5: settings that do not load, landed during the Check step or the merge step's wait, stop the lane unmerged and name the file", async () => {
    for (const at of ["check", "wait"] as const)
      for (const text of [UNKNOWN_KEY, NOT_TOML]) {
        const what = `${at}: ${text}`;
        const w = world("work", { checks: [TEST] });
        const { lane, merges } = await w.next({ at, files: { ".cirak.toml": text } });
        expect(merges, what).toEqual([]);
        expect(lane, what).toMatchObject({ _tag: "Parked", reason: expect.stringContaining(".cirak.toml") });
      }
  });

  it("p6: with nothing landed, the PR merges with each check run exactly once at its commit", async () => {
    const w = world("work", { checks: [TEST, LINT] });
    const { lane, merges } = await w.next(null);
    expect(mergedOf(merges)).toEqual([{ pr: PR, sha: w.sha }]);
    expect(lane._tag).toBe("Done");
    for (const name of ["test", "lint"]) expect(w.ran().filter((r) => r.label === name), name).toEqual([{ label: name, commit: w.sha }]);
  });

  it("p7: a commit that leaves the settings alone, landed during the merge step's wait, makes no check run again", async () => {
    const w = world("work", { checks: [TEST, LINT] });
    const { lane, merges } = await w.next({ at: "wait", files: { "NOTES.md": "notes\n" } });
    expect(merges).toHaveLength(1);
    expect(lane._tag).toBe("Done");
    for (const name of ["test", "lint"]) expect(w.ran().filter((r) => r.label === name), name).toHaveLength(1);
  });

  it("p8: a check that lands before the rule changes' merge step fetches, or during its wait, runs at that PR's final commit before it merges", async () => {
    for (const at of ["pr", "wait"] as const) {
      const w = world("rules", { checks: [TEST] });
      const { merges, head } = await w.next({ at, files: { ".cirak.toml": w.toml({ checks: [TEST, LINT] }) } });
      expect(mergedOf(merges), at).toEqual([{ pr: PR, sha: head }]);
      expect(labelsAt(merges[0]!.before, head), at).toContain("lint");
    }
  });

  it("p9: settings that do not load, landed after the rule changes' merge run started, stop the lane unmerged and name the file", async () => {
    for (const at of ["pr", "wait"] as const) {
      const w = world("rules", { checks: [TEST] });
      const { lane, merges } = await w.next({ at, files: { ".cirak.toml": UNKNOWN_KEY } });
      expect(merges, at).toEqual([]);
      expect(lane, at).toMatchObject({ _tag: "Parked", reason: expect.stringContaining(".cirak.toml") });
    }
  });

  it("p10: an `[exam] paths` entry for a file the PR changes, landed during the Check step, makes the PR wait for the owner's yes", async () => {
    const w = world("work", { checks: [TEST] });
    const { lane, merges } = await w.next({ at: "check", files: { ".cirak.toml": w.toml({ checks: [TEST], exam: [FILE] }) } });
    expect(merges).toEqual([]);
    expect(lane._tag).toBe("AwaitShipOk");
  });
});
