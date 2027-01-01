import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { afterEach, describe, expect, it, vi } from "vitest";

// A teammate's settings change must not stop a lane with a false "main is already red", and a stop over settings names
// the right place to fix them (issue #202). The `cirak next` command, git, the store and the checks are real, and each
// world runs `cirak next` once. GitHub and the models are stand-ins, and origin is a bare folder on this machine. The
// check scripts live in the repo, so a commit can remove one.

type PrNow = { readonly head: string; readonly branch: string; readonly state: "open"; readonly merged: null; readonly url: string };

const hub = vi.hoisted(() => {
  const unset = (): never => {
    throw new Error("no world in this test");
  };
  return {
    pr: unset as () => PrNow,
    /** GitHub is asked for its checks: the merge step is in its wait. Answers how GitHub's own check ended. */
    asked: unset as () => "green" | "red",
    merge: unset as (ready: { readonly pr: number; readonly sha: string }, method: string) => string,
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
    githubChecks: () => E.sync(() => ({ complete: true, contexts: [{ name: "suite", kind: "check", required: true, state: hub.asked() }] })),
    merge: (_repo: unknown, ready: { readonly pr: number; readonly sha: string }, method: string) => E.sync(() => hub.merge(ready, method)),
  };
  return { ...actual, layer: Layer.succeed(actual.Forge, fake as never) };
});

// The reviewer passes the one line it judges. The writer of the rule changes hands back its one file.
vi.mock("./lean.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lean.ts")>();
  const { Effect: E, Layer } = await import("effect");
  const review = {
    rows: [{ id: "c1", grade: "pass", where: [{ file: "src/posts.ts", first: 1, last: 1 }], says: "read the changed line", limit: null }],
    findings: [],
    skipped: [],
    gaps: [],
  };
  const written = { files: [{ path: "src/posts.ts", text: "export const post = () => 2;\n" }] };
  const fake = {
    run: (ask: { readonly form: unknown }) => {
      const { properties } = ask.form as { readonly properties: Readonly<Record<string, unknown>> };
      const form = "rows" in properties ? review : written;
      return E.succeed({ session: "s1", form, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 });
    },
  };
  return { ...actual, layer: Layer.succeed(actual.Lean, fake as never) };
});

// No test reads this machine's own Claude logs.
vi.mock("./logs.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./logs.ts")>()),
  childSpends: () => [],
}));

import { command } from "./command.ts";
import { CIRAK_VERSION, defaults, rulesOf } from "./config.ts";
import { failureLine } from "./failure.ts";
import type { Event, Lane } from "./lane.ts";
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

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const identify = (at: string) => {
  sh(at, "config", "user.email", "t@t");
  sh(at, "config", "user.name", "t");
  sh(at, "config", "commit.gpgsign", "false");
};

/** Files by path; null removes one. */
type Files = Readonly<Record<string, string | null>>;

const commit = (at: string, files: Files): string => {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) {
      rmSync(join(at, path));
      continue;
    }
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), text);
  }
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", "posts");
  return sh(at, "rev-parse", "HEAD");
};

/**
 * `script`: the script in the repo that the check calls. `strict` passes on the default branch's file and fails on the
 * PR's first version; `fail` fails everywhere.
 */
type Check = { readonly name: string; readonly script: string; readonly does?: "pass" | "strict" | "fail" };
type Settings = { readonly checks: ReadonlyArray<Check>; readonly method?: "merge" | "squash" | "rebase"; readonly github?: "every" | "none" };

const scriptPath = (script: string) => `checks/${script}.sh`;

/** It logs its name and the commit, outside the copies, and pushes the teammate's commit when one is set to land then. */
const scriptText = ({ script, does = "pass" }: Check): string =>
  [
    `echo "${script} $(git rev-parse HEAD)" >> "$1/log"`,
    `if mv "$1/land-in-${script}" "$1/landed" 2>/dev/null; then`,
    '  git -C "$1/mate" push -q origin main || exit 1',
    "fi",
    ...(does === "strict" ? [`if grep -q "=> 1" ${FILE}; then exit 1; fi`] : []),
    does === "fail" ? "exit 1" : "exit 0",
    "",
  ].join("\n");

type Ran = { readonly script: string; readonly commit: string };
type Merge = { readonly pr: number; readonly sha: string; readonly method: string; readonly before: ReadonlyArray<Ran> };

/**
 * When something lands. `pr`: when GitHub is first asked for the PR, after the command read its settings and before the
 * step fetches. `check`: during the first run of the last check set at the start. `wait`: when GitHub is first asked for
 * its checks, in the merge step.
 */
type Moment = "pr" | "check" | "wait";
/** A teammate's commit on the default branch, or a change to this machine only. */
type Landing = { readonly at: Moment; readonly files: Files } | { readonly at: "pr" | "wait"; readonly here: () => void };

/**
 * Where the lane is, always with PR 7 open. `check`: the work's Check step. `ship`: the work's merge step, with an older
 * pass that does not say what it ran. `rules`: the merge step of the approved rule changes, with a pass that covers the
 * checks. `rules-old`: the same, with an older pass.
 */
type Place = "check" | "ship" | "rules" | "rules-old";

const world = (place: Place, start: Settings) => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-landed-settings-"));
  made.push(dir);
  mkdirSync(join(dir, "owner"));
  vi.stubEnv("HOME", join(dir, "owner"));
  vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
  vi.stubEnv("CIRAK_HOME", join(dir, "cirak"));
  writeFileSync(join(dir, "log"), "");

  /** The person's own settings file, which loads at the start of the run. */
  const own = join(dir, "config", "cirak", "config.toml");
  mkdirSync(dirname(own), { recursive: true });
  writeFileSync(own, "[fix]\nrounds = 2\n");

  const run = (script: string) => ["sh", scriptPath(script), dir];
  const toml = ({ checks, method = "squash", github = "every" }: Settings): string =>
    [
      "[checks]",
      `github = ${JSON.stringify(github)}`,
      "within = 60",
      ...checks.flatMap(({ name, script }) => ["", "[[checks.run]]", `name = ${JSON.stringify(name)}`, `run = ${JSON.stringify(run(script))}`]),
      "",
      "[ship]",
      `method = ${JSON.stringify(method)}`,
      "",
    ].join("\n");
  /** The settings file, and every script it calls. */
  const filesOf = (settings: Settings): Files => ({
    ...Object.fromEntries(settings.checks.map((check) => [scriptPath(check.script), scriptText(check)])),
    ".cirak.toml": toml(settings),
  });

  // The origin's path names github.com/acme/web, so the folder reads as that repo.
  const origin = join(dir, "github.com", "acme", "web.git");
  const mate = join(dir, "mate");
  const root = join(dir, "root");
  mkdirSync(dirname(origin), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", mate]);
  identify(mate);
  sh(mate, "remote", "add", "origin", origin);
  commit(mate, { [FILE]: "export const post = () => 0;\n", ...filesOf(start) });
  sh(mate, "push", "-q", "origin", "main");

  const work = place === "check" || place === "ship";
  const branch = work ? `cirak-${ISSUE}` : `cirak-${ISSUE}-rules`;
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
  const covered = { install: [], checks: start.checks.map(({ name, script }) => ({ name, run: run(script) })) };
  const events: ReadonlyArray<Event> = work
    ? [
        triaged,
        { _tag: "Planned", plan: "Post once" },
        { _tag: "PlanApproved" },
        { _tag: "Built", pr: PR },
        ...(place === "ship"
          ? ([
              { _tag: "ChecksPassed", sha },
              { _tag: "ReviewPassed", sha, judged: [{ id: "c1", version: 1 }] },
            ] satisfies ReadonlyArray<Event>)
          : []),
      ]
    : [
        triaged,
        { _tag: "Planned", plan: "Post once", exam: [{ path: FILE, change: "post one time", why: "the owner asked" }] },
        { _tag: "PlanApproved" },
        { _tag: "ExamLanded", pr: PR, sha, files: [FILE] },
        { _tag: "ExamReviewed", sha, clean: true, ...(place === "rules" ? { covered } : {}) },
        { _tag: "ExamApproved" },
      ];

  const ran = (): ReadonlyArray<Ran> =>
    readFileSync(join(dir, "log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [script, at] = line.split(" ");
        return { script: script!, commit: at! };
      });

  const inStore = <A>(use: (store: StoreLive.Store["Service"]) => Effect.Effect<A, unknown>): Promise<A> =>
    Effect.runPromise(StoreLive.Store.pipe(Effect.flatMap(use), Effect.provide(StoreLive.layer)) as Effect.Effect<A>);

  /** Runs the real `cirak next` once, while `landing` lands. `suite`: how GitHub's own check on the PR ended. */
  const next = async (landing: Landing, suite: "green" | "red" = "green") => {
    const landed = "files" in landing ? commit(mate, landing.files) : null;
    if (landing.at === "check") writeFileSync(join(dir, `land-in-${start.checks.at(-1)!.script}`), "");
    let waiting: Moment | null = landing.at;
    const land = (now: Moment) => {
      if (waiting !== now) return;
      waiting = null;
      if ("here" in landing) landing.here();
      else sh(mate, "push", "-q", "origin", "main");
    };
    const merges: Array<Merge> = [];
    hub.pr = () => {
      land("pr");
      return { head: sh(origin, "rev-parse", `refs/heads/${branch}`), branch, state: "open", merged: null, url: `https://github.com/acme/web/pull/${PR}` };
    };
    hub.asked = () => {
      land("wait");
      return suite;
    };
    hub.merge = (ready, method) => {
      merges.push({ pr: ready.pr, sha: ready.sha, method, before: ran() });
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
    // The story: the command itself went through, and what was to land did.
    expect(refused).toBeNull();
    if (landed !== null) expect(sh(origin, "rev-parse", "refs/heads/main")).toBe(landed);
    else expect(waiting).toBeNull();
    const { lane } = await inStore((store) => store.read(repo, ISSUE, rules));
    return { lane, merges, landed: landed ?? "", head: sh(origin, "rev-parse", `refs/heads/${branch}`) };
  };

  /** Is commit `older` in the history of `newer`. */
  const holds = (newer: string, older: string) => sh(origin, "merge-base", older, newer) === older;
  return { sha, own, toml, filesOf, ran, next, holds };
};

const scriptsAt = (ran: ReadonlyArray<Ran>, sha: string) => ran.filter((r) => r.commit === sha).map((r) => r.script);
const mergedOf = (merges: ReadonlyArray<Merge>) => merges.map(({ pr, sha }) => ({ pr, sha }));
/** Why the lane stopped, or nothing when it did not. */
const reasonOf = (lane: Lane): string => (lane._tag === "Parked" ? lane.reason : "");

const MAIN_RED = /main is already red/i;
/** Advice to put something right on the default branch, in any wording close to it. */
const FIX_THERE = /\b(fix|change|correct|edit|lower)\b.{0,60}\bdefault branch/i;

const NAME = "posts-suite";
const OLD: Check = { name: NAME, script: "old" };
const NEW: Check = { name: NAME, script: "new" };
const OTHER: Check = { name: "other", script: "kept" };
const GONE: Files = { [scriptPath("old")]: null };

describe("settings that land while the lane is checked and merged", { timeout: 180_000 }, () => {
  it("p1: a check command that changes during the merge step's wait, its old script gone, runs at the PR's new commit and the PR merges in that run", async () => {
    const w = world("check", { checks: [OLD] });
    const { lane, merges, landed, head } = await w.next({ at: "wait", files: { ...w.filesOf({ checks: [NEW] }), ...GONE } });
    expect(reasonOf(lane)).not.toMatch(MAIN_RED);
    expect(mergedOf(merges)).toEqual([{ pr: PR, sha: head }]);
    expect(w.holds(head, landed)).toBe(true);
    expect(scriptsAt(merges[0]!.before, head)).toContain("new");
    expect(lane._tag).toBe("Done");
  });

  it("p2: a check that fails in the Check step while a commit changes or drops it does not make main red", async () => {
    const red: Check = { ...OLD, does: "strict" };
    const cases: ReadonlyArray<{ readonly what: string; readonly from: Settings; readonly to: Settings; readonly runs: string }> = [
      { what: "changed", from: { checks: [red] }, to: { checks: [NEW] }, runs: "new" },
      { what: "dropped", from: { checks: [OTHER, red] }, to: { checks: [OTHER] }, runs: "kept" },
    ];
    for (const { what, from, to, runs } of cases) {
      const w = world("check", from);
      const { lane, merges, landed, head } = await w.next({ at: "check", files: { ...w.filesOf(to), ...GONE } });
      // The old check did run, and fail, at the PR's first commit.
      expect(scriptsAt(w.ran(), w.sha), what).toContain("old");
      expect(reasonOf(lane), what).not.toMatch(MAIN_RED);
      // The step is gone through again with the default branch taken in, and nothing there is red.
      expect(w.holds(head, landed), what).toBe(true);
      expect(scriptsAt(w.ran(), head), what).toContain(runs);
      expect(mergedOf(merges), what).toEqual([{ pr: PR, sha: head }]);
      expect(lane._tag, what).toBe("Done");
    }
  });

  it("p3: a check that fails in a merge step while a commit changes its command does not make main red, for the work's PR and the rule changes' PR", async () => {
    for (const place of ["ship", "rules-old"] as const) {
      const w = world(place, { checks: [{ ...OLD, does: "strict" }] });
      const { lane, merges, landed, head } = await w.next({ at: "check", files: { ...w.filesOf({ checks: [NEW] }), ...GONE } });
      // The merge step ran the old check itself, at the PR's first commit.
      expect(scriptsAt(w.ran(), w.sha), place).toContain("old");
      expect(reasonOf(lane), place).not.toMatch(MAIN_RED);
      expect(w.holds(head, landed), place).toBe(true);
      expect(scriptsAt(w.ran(), head), place).toContain("new");
      expect(mergedOf(merges), place).toEqual([{ pr: PR, sha: head }]);
    }
  });

  it("p4: rule changes rewritten because main changed their file are checked with the command that landed with it, and wait for the owner's yes", async () => {
    const w = world("rules", { checks: [OLD] });
    const { lane, merges, landed, head } = await w.next({
      at: "pr",
      files: { ...w.filesOf({ checks: [NEW] }), ...GONE, [FILE]: "export const post = (times = 1) => 0;\n" },
    });
    expect(reasonOf(lane)).not.toMatch(MAIN_RED);
    expect(head).not.toBe(w.sha);
    expect(w.holds(head, landed)).toBe(true);
    expect(scriptsAt(w.ran(), head)).toContain("new");
    expect(lane._tag).toBe("AwaitExamOk");
    expect(merges).toEqual([]);
  });

  it("p5: a check command that changes during the Check step and fails on the PR and on the default branch stops the lane as main red", async () => {
    const w = world("check", { checks: [OLD] });
    // The old script stays and passes, so only the new command can be what is red.
    const { lane, merges, landed } = await w.next({ at: "check", files: w.filesOf({ checks: [{ ...NEW, does: "fail" }] }) });
    expect(merges).toEqual([]);
    expect(lane._tag).toBe("Parked");
    expect(reasonOf(lane)).toMatch(MAIN_RED);
    expect(reasonOf(lane)).toContain(NAME);
    expect(scriptsAt(w.ran(), landed)).toContain("new");
  });

  it("p9: a merge method that lands during the Check step, or before the rule changes' merge step fetches, is the one GitHub is asked for", async () => {
    for (const [place, at] of [["check", "check"], ["rules", "pr"]] as const) {
      const w = world(place, { checks: [OLD], method: "merge" });
      const { merges } = await w.next({ at, files: w.filesOf({ checks: [OLD], method: "rebase" }) });
      expect(merges.map(({ pr, method }) => ({ pr, method })), place).toEqual([{ pr: PR, method: "rebase" }]);
    }
  });

  it("p10: `[checks] github` that lands as `none` during the Check step, or before the rule changes' merge step fetches, lets a PR with a red GitHub check merge", async () => {
    for (const [place, at] of [["check", "check"], ["rules", "pr"]] as const) {
      const w = world(place, { checks: [OLD], github: "every" });
      const { merges, head } = await w.next({ at, files: w.filesOf({ checks: [OLD], github: "none" }) }, "red");
      expect(mergedOf(merges), place).toEqual([{ pr: PR, sha: head }]);
    }
  });
});

describe("the stop when settings do not load says where to fix them", { timeout: 180_000 }, () => {
  /** Before the Check step fetches, during it, in the merge step's wait, and before the rule changes' merge step fetches. */
  const MOMENTS = [
    ["check", "pr"],
    ["check", "check"],
    ["check", "wait"],
    ["rules", "pr"],
  ] as const;

  it("p6: a minimum newer than this çırak stops the lane unmerged, and the reason says to update çırak, not to fix the default branch", async () => {
    for (const [place, at] of MOMENTS) {
      const what = `${place}, ${at}`;
      const w = world(place, { checks: [OLD] });
      const text = `[cirak]\nminimum = ${CIRAK_VERSION + 1}\n\n${w.toml({ checks: [OLD] })}`;
      const { lane, merges } = await w.next({ at, files: { ".cirak.toml": text } });
      expect(merges, what).toEqual([]);
      expect(lane._tag, what).toBe("Parked");
      expect(reasonOf(lane), what).toMatch(/update/i);
      expect(reasonOf(lane), what).toMatch(/çırak/i);
      expect(reasonOf(lane), what).not.toMatch(FIX_THERE);
    }
  });

  it("p7: a person's own settings file that stops loading stops the lane unmerged, and the reason names that file, not the default branch as the place to fix", async () => {
    const breaks: ReadonlyArray<{ readonly what: string; readonly to: (own: string) => void }> = [
      { what: "not TOML", to: (own) => writeFileSync(own, "[checks\n") },
      { what: "an unknown key", to: (own) => writeFileSync(own, "[checks]\nbrandnew = 1\n") },
      {
        // A folder at its path cannot be read as a file, whoever runs the test.
        what: "not readable",
        to: (own) => {
          rmSync(own);
          mkdirSync(own);
        },
      },
    ];
    for (const [place, at] of [["check", "pr"], ["check", "wait"], ["rules", "pr"]] as const)
      for (const { what: how, to } of breaks) {
        const what = `${place}, ${at}: ${how}`;
        const w = world(place, { checks: [OLD] });
        const { lane, merges } = await w.next({ at, here: () => to(w.own) });
        expect(merges, what).toEqual([]);
        expect(lane._tag, what).toBe("Parked");
        expect(reasonOf(lane), what).toContain(w.own);
        expect(reasonOf(lane), what).not.toMatch(FIX_THERE);
      }
  });

  it("p8: an unknown key in the repo's settings stops the lane unmerged, and the reason says to fix it on the default branch", async () => {
    for (const [place, at] of MOMENTS) {
      const what = `${place}, ${at}`;
      const w = world(place, { checks: [OLD] });
      const { lane, merges } = await w.next({ at, files: { ".cirak.toml": "[checks]\nbrandnew = 1\n" } });
      expect(merges, what).toEqual([]);
      expect(lane._tag, what).toBe("Parked");
      expect(reasonOf(lane), what).toContain(".cirak.toml");
      expect(reasonOf(lane), what).toMatch(FIX_THERE);
    }
  });
});
