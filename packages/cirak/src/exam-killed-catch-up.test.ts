import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { afterEach, describe, expect, it, vi } from "vitest";

// A run is killed after it pushed the moved default branch into the rule changes' PR, and before it saved that step. The
// next `cirak next` must go on from that commit, and from nobody else's (issue #206). The review of the rule changes also
// looks at the default branch again before it says main is red. The `cirak next` command, git, the store and the checks are
// real. GitHub and the models are stand-ins, and origin is a bare folder on this machine.

type PrNow = { readonly head: string; readonly branch: string; readonly state: "open"; readonly merged: null; readonly url: string };

const hub = vi.hoisted(() => {
  const unset = (): never => {
    throw new Error("no world in this test");
  };
  return {
    pr: unset as () => PrNow,
    merge: unset as (ready: { readonly pr: number; readonly sha: string }) => string,
    /** A model is asked: to review, in the copy at `cwd`, or to write. */
    asked: unset as (what: "review" | "write", cwd: string) => void,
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
    githubChecks: () => E.succeed({ complete: true, contexts: [] }),
    merge: (_repo: unknown, ready: { readonly pr: number; readonly sha: string }) => E.sync(() => hub.merge(ready)),
  };
  return { ...actual, layer: Layer.succeed(actual.Forge, fake as never) };
});

// The reviewer passes the one line it judges. A writer, if one is asked, hands back the one rule file.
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
    run: (ask: { readonly form: unknown; readonly cwd: string }) =>
      E.sync(() => {
        const { properties } = ask.form as { readonly properties: Readonly<Record<string, unknown>> };
        const reviews = "rows" in properties;
        hub.asked(reviews ? "review" : "write", ask.cwd);
        return { session: "s1", form: reviews ? review : written, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 };
      }),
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
import type { Event, Lane } from "./lane.ts";
import * as StoreLive from "./store.ts";

const repo = { owner: "acme", name: "web" };
const ISSUE = 8;
const PR = 7;
/** The one rule file, and a file that is none. */
const FILE = "src/posts.ts";
const NOTES = "docs/notes.md";
const RULE_TEXT = "export const post = () => 1;\n";
const NAME = "posts-suite";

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

type Files = Readonly<Record<string, string>>;

const write = (at: string, files: Files) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), text);
  }
  sh(at, "add", "-A");
};

const commit = (at: string, files: Files): string => {
  write(at, files);
  sh(at, "commit", "-q", "-m", "posts");
  return sh(at, "rev-parse", "HEAD");
};

/** The one check's script, in the repo: `old` at the start, `new` after someone changed its command. */
type Script = "old" | "new";
type Ran = { readonly script: string; readonly commit: string };
type Merge = { readonly pr: number; readonly sha: string; readonly before: ReadonlyArray<Ran> };
/** Where a check runs when a commit lands: on the rule changes, or on the default branch. */
type During = "rules" | "main";

/** It logs its name and the commit, outside the copies, and pushes the teammate's commit when one is set to land then. */
const scriptText = (script: Script, passes: boolean): string =>
  [
    `echo "${script} $(git rev-parse HEAD)" >> "$1/log"`,
    `if grep -q "=> 0" ${FILE}; then on=main; else on=rules; fi`,
    'if mv "$1/land-$on" "$1/landed" 2>/dev/null; then',
    '  git -C "$1/mate" push -q origin main || exit 1',
    "fi",
    passes ? "exit 0" : "exit 1",
    "",
  ].join("\n");

/** `review`: the lane is at the review of its rule changes. `merge`: at their merge, after the owner's yes. */
type Place = "review" | "merge";
const PLACES: ReadonlyArray<Place> = ["review", "merge"];

/** A lane whose rule changes are on PR 7, one commit on top of the default branch. `passes`: how its one check ends. */
const world = async (place: Place, passes = true) => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-exam-killed-"));
  made.push(dir);
  mkdirSync(join(dir, "owner"));
  vi.stubEnv("HOME", join(dir, "owner"));
  vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
  vi.stubEnv("CIRAK_HOME", join(dir, "cirak"));
  writeFileSync(join(dir, "log"), "");

  const run = (script: Script) => ["sh", `checks/${script}.sh`, dir];
  const settings = (script: Script, green: boolean): Files => ({
    [`checks/${script}.sh`]: scriptText(script, green),
    ".cirak.toml": [
      "[checks]",
      'github = "none"',
      "within = 60",
      "",
      "[[checks.run]]",
      `name = ${JSON.stringify(NAME)}`,
      `run = ${JSON.stringify(run(script))}`,
      "",
    ].join("\n"),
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
  commit(mate, { [FILE]: "export const post = () => 0;\n", [NOTES]: "first\n", ...settings("old", passes) });
  sh(mate, "push", "-q", "origin", "main");

  const branch = `cirak-${ISSUE}-rules`;
  sh(mate, "checkout", "-q", "-b", branch);
  const sha = commit(mate, { [FILE]: RULE_TEXT });
  sh(mate, "push", "-q", "origin", branch);
  sh(mate, "checkout", "-q", "main");
  // As GitHub does, the PR's own ref follows its branch.
  sh(origin, "symbolic-ref", `refs/pull/${PR}/head`, `refs/heads/${branch}`);

  // The owner's folder has every commit so far. What comes later it has to fetch, as on another machine.
  execFileSync("git", ["clone", "-q", origin, root], { stdio: "ignore" });
  identify(root);
  vi.spyOn(process, "cwd").mockReturnValue(root);
  vi.spyOn(console, "log").mockImplementation(() => {});

  const ran = (): ReadonlyArray<Ran> =>
    readFileSync(join(dir, "log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [script, at] = line.split(" ");
        return { script: script!, commit: at! };
      });
  const head = () => sh(origin, "rev-parse", `refs/heads/${branch}`);

  const reviewedAt: Array<string> = [];
  let writes = 0;
  hub.asked = (what, cwd) => {
    if (what === "review") reviewedAt.push(sh(cwd, "rev-parse", "HEAD"));
    else writes++;
  };
  const merges: Array<Merge> = [];
  hub.merge = (ready) => {
    merges.push({ pr: ready.pr, sha: ready.sha, before: ran() });
    return "c".repeat(40);
  };

  const inStore = <A>(use: (store: StoreLive.Store["Service"]) => Effect.Effect<A, unknown>): Promise<A> =>
    Effect.runPromise(StoreLive.Store.pipe(Effect.flatMap(use), Effect.provide(StoreLive.layer)) as Effect.Effect<A>);
  const rules = rulesOf(defaults);
  const events: ReadonlyArray<Event> = [
    { _tag: "Triaged", doneWhen: ["posts once"] },
    { _tag: "Planned", plan: "Post once", exam: [{ path: FILE, change: "post one time", why: "the owner asked" }] },
    { _tag: "PlanApproved" },
    { _tag: "ExamLanded", pr: PR, sha, files: [FILE] },
    ...(place === "merge"
      ? ([
          { _tag: "ExamReviewed", sha, clean: true, covered: { install: [], checks: [{ name: NAME, run: run("old") }] } },
          { _tag: "ExamApproved" },
        ] satisfies ReadonlyArray<Event>)
      : []),
  ];
  await inStore((store) =>
    Effect.gen(function* () {
      let kept = yield* store.read(repo, ISSUE, rules);
      for (const event of events) kept = yield* store.append(repo, ISSUE, kept, event, rules);
    }),
  );

  /** One commit on the default branch, on origin at once. */
  const moveMain = (files: Files): string => {
    const tip = commit(mate, files);
    sh(mate, "push", "-q", "origin", "main");
    return tip;
  };

  return {
    sha,
    head,
    ran,
    merges,
    reviewedAt,
    writes: () => writes,
    settings,
    moveMain,
    /**
     * The default branch moved, and the rule branch on origin is at the merge of it that a run pushed and did not save.
     * `other`: files that read differently in that merge, so it is not çırak's own. Its date is old, so a second merge
     * of the same commits never gets the same id.
     */
    killed: (other: Files = {}): string => {
      const tip = moveMain({ [NOTES]: "second\n" });
      sh(mate, "checkout", "-q", "--detach", tip);
      write(mate, { [FILE]: RULE_TEXT, ...other });
      const date = "2001-02-03T04:05:06Z";
      const merged = execFileSync(
        "git",
        ["-C", mate, "commit-tree", sh(mate, "write-tree"), "-p", sha, "-p", tip, "-m", `Take main into the rule changes for #${ISSUE}`],
        { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } },
      ).trim();
      sh(mate, "reset", "-q", "--hard");
      sh(mate, "checkout", "-q", "main");
      sh(mate, "push", "-q", "origin", `${merged}:refs/heads/${branch}`);
      return merged;
    },
    /** A teammate's commit on the default branch that reaches origin while the check runs there for the first time. */
    landDuring: (during: During, files: Files): string => {
      const landed = commit(mate, files);
      writeFileSync(join(dir, `land-${during}`), "");
      return landed;
    },
    mainNow: () => sh(origin, "rev-parse", "refs/heads/main"),
    /** Is commit `older` in the history of `newer`. */
    holds: (newer: string, older: string) => sh(origin, "merge-base", older, newer) === older,
    /** Runs the real `cirak next` once. `lags`: GitHub's first answer still names the head the lane saved. */
    next: async ({ lags = false } = {}) => {
      let late = lags;
      hub.pr = () => {
        const at = late ? sha : head();
        late = false;
        return { head: at, branch, state: "open", merged: null, url: `https://github.com/acme/web/pull/${PR}` };
      };
      const refused = await Effect.runPromise(
        (Command.runWith(command, { version: "0.0.0" })(["next", "--issue", String(ISSUE)]) as Effect.Effect<void, unknown, never>).pipe(
          Effect.as(null),
          Effect.catchCause((cause) => Effect.succeed(failureLine(cause))),
          Effect.provide(NodeServices.layer),
        ) as Effect.Effect<string | null>,
      );
      // The story: the command itself went through.
      expect(refused).toBeNull();
      return inStore((store) => store.read(repo, ISSUE, rules));
    },
  };
};

const scriptsAt = (ran: ReadonlyArray<Ran>, sha: string) => ran.filter((r) => r.commit === sha).map((r) => r.script);
const mergedOf = (merges: ReadonlyArray<Merge>) => merges.map(({ pr, sha }) => ({ pr, sha }));
/** Why the lane stopped, or nothing when it did not. */
const reasonOf = (lane: Lane): string => (lane._tag === "Parked" ? lane.reason : "");
/** The commit the owner is asked about, or null when the lane does not wait for that yes. */
const askedAbout = (lane: Lane): string | null => (lane._tag === "AwaitExamOk" ? lane.sha : null);

const CHANGED = /someone changed it/i;
const MAIN_RED = /main is already red/i;

describe("a run killed after it pushed the default branch into the rule changes' PR", { timeout: 180_000 }, () => {
  it("p1: at the review, the next run checks and reviews the killed run's merge commit and waits for the owner's yes there", async () => {
    const w = await world("review");
    const merged = w.killed();
    const { lane } = await w.next();
    expect(reasonOf(lane)).toBe("");
    expect(askedAbout(lane)).toBe(merged);
    expect(scriptsAt(w.ran(), merged)).toContain("old");
    expect(w.reviewedAt).toEqual([merged]);
    expect(w.head()).toBe(merged);
  });

  it("p2: at the merge, the next run checks the killed run's merge commit and merges the PR at it", async () => {
    const w = await world("merge");
    const merged = w.killed();
    const { lane } = await w.next();
    expect(reasonOf(lane)).not.toMatch(CHANGED);
    expect(mergedOf(w.merges)).toEqual([{ pr: PR, sha: merged }]);
    expect(scriptsAt(w.merges[0]!.before, merged)).toContain("old");
    expect(w.head()).toBe(merged);
  });

  it("p3: when the default branch moved once more after the kill, the PR ends with the killed run's merge commit and the newest default branch commit", async () => {
    for (const place of PLACES) {
      const w = await world(place);
      const merged = w.killed();
      const newest = w.moveMain({ "src/other.ts": "export const other = 1;\n" });
      const { lane } = await w.next();
      expect(reasonOf(lane), place).not.toMatch(CHANGED);
      const head = w.head();
      expect(w.holds(head, merged), place).toBe(true);
      expect(w.holds(head, newest), place).toBe(true);
      if (place === "review") expect(askedAbout(lane), place).toBe(head);
      else expect(mergedOf(w.merges), place).toEqual([{ pr: PR, sha: head }]);
    }
  });

  it("p4: when GitHub's first answer still names the old head, the lane goes on from the killed run's merge commit with no second merge", async () => {
    for (const place of PLACES) {
      const w = await world(place);
      const merged = w.killed();
      const { lane } = await w.next({ lags: true });
      expect(w.head(), place).toBe(merged);
      if (place === "review") {
        expect(reasonOf(lane), place).toBe("");
        expect(askedAbout(lane), place).toBe(merged);
      } else expect(mergedOf(w.merges), place).toEqual([{ pr: PR, sha: merged }]);
    }
  });

  it("p5: a commit that looks like that merge but has another text in a rule file or any other file stops the lane unmerged", async () => {
    const cases: ReadonlyArray<{ readonly what: string; readonly other: Files }> = [
      { what: "a rule file", other: { [FILE]: "export const post = () => 9;\n" } },
      { what: "a file the default branch changed", other: { [NOTES]: "mine\n" } },
      { what: "a file the default branch does not have", other: { "src/extra.ts": "export const extra = 1;\n" } },
    ];
    for (const place of PLACES)
      for (const { what: where, other } of cases) {
        const what = `${place}: ${where}`;
        const w = await world(place);
        w.killed(other);
        const { lane } = await w.next();
        expect(lane._tag, what).toBe("Parked");
        expect(reasonOf(lane), what).toMatch(CHANGED);
        expect(w.merges, what).toEqual([]);
      }
  });
});

describe("a check that is red on the rule changes and on the default branch before their review", { timeout: 180_000 }, () => {
  it("p6: when a commit that changes its command to a passing one lands while it runs, the lane goes on to the owner's yes with the new command", async () => {
    for (const during of ["rules", "main"] as const) {
      const w = await world("review", false);
      const landed = w.landDuring(during, w.settings("new", true));
      const { lane } = await w.next();
      // The story: the old check failed on the rule changes and on the default branch, and the commit landed.
      expect(w.mainNow(), during).toBe(landed);
      expect(scriptsAt(w.ran(), w.sha), during).toContain("old");
      expect(w.ran().some((r) => r.script === "old" && r.commit !== w.sha), during).toBe(true);

      expect(reasonOf(lane), during).not.toMatch(MAIN_RED);
      const head = w.head();
      expect(askedAbout(lane), during).toBe(head);
      expect(w.holds(head, landed), during).toBe(true);
      expect(scriptsAt(w.ran(), head), during).toContain("new");
    }
  });

  it("p7: when the default branch still sets it with the same command, the lane stops as main red and the writer is not asked again", async () => {
    for (const moves of [false, true]) {
      const what = moves ? "another file changes while it runs" : "nothing lands";
      const w = await world("review", false);
      const landed = moves ? w.landDuring("rules", { [NOTES]: "second\n" }) : w.mainNow();
      const { lane, events } = await w.next();
      expect(w.mainNow(), what).toBe(landed);
      expect(lane._tag, what).toBe("Parked");
      expect(reasonOf(lane), what).toMatch(MAIN_RED);
      expect(reasonOf(lane), what).toContain(NAME);
      expect(events.map((e) => e._tag), what).not.toContain("ExamRedo");
      expect(w.writes(), what).toBe(0);
    }
  });
});
