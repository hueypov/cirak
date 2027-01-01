import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { afterEach, describe, expect, it, vi } from "vitest";

// The review of the rule changes stops over something in the default branch's `.cirak.toml`. The person fixes it there and
// resumes, and the lane must go on (issue #202). The `cirak next` and `cirak resume` commands, git, the store and the checks
// are real. GitHub and the reviewer are stand-ins, and origin is a bare folder on this machine.

type PrNow = { readonly head: string; readonly branch: string; readonly state: "open"; readonly merged: null; readonly url: string };

const hub = vi.hoisted(() => ({
  pr: (): PrNow => {
    throw new Error("no world in this test");
  },
}));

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
    merge: no,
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

/** The scripts the settings call, by name. null: not set. */
type Settings = { readonly check: string | null; readonly install: string | null };

/** A lane at the review of its rule changes, whose PR 7 stands on the default branch commit that holds `start`. */
const world = async (start: Settings) => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-exam-resume-"));
  made.push(dir);
  mkdirSync(join(dir, "owner"));
  vi.stubEnv("HOME", join(dir, "owner"));
  vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
  vi.stubEnv("CIRAK_HOME", join(dir, "cirak"));
  writeFileSync(join(dir, "log"), "");

  const toml = ({ check, install }: Settings): string =>
    [
      "[checks]",
      'github = "none"',
      "within = 60",
      ...(install === null ? [] : [`install = ${JSON.stringify(["sh", `checks/${install}.sh`])}`]),
      ...(check === null ? [] : ["", "[[checks.run]]", 'name = "posts-suite"', `run = ${JSON.stringify(["sh", `checks/${check}.sh`, dir])}`]),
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
  // Both right scripts are there from the start, so only `.cirak.toml` is ever wrong.
  commit(mate, {
    [FILE]: "export const post = () => 0;\n",
    "checks/suite.sh": 'echo "$(git rev-parse HEAD)" >> "$1/log"\nexit 0\n',
    "checks/setup.sh": "exit 0\n",
    ".cirak.toml": toml(start),
  });
  sh(mate, "push", "-q", "origin", "main");

  const branch = `cirak-${ISSUE}-rules`;
  sh(mate, "checkout", "-q", "-b", branch);
  const sha = commit(mate, { [FILE]: "export const post = () => 1;\n" });
  sh(mate, "push", "-q", "origin", branch);
  sh(mate, "checkout", "-q", "main");
  // As GitHub does, the PR's own ref follows its branch.
  sh(origin, "symbolic-ref", `refs/pull/${PR}/head`, `refs/heads/${branch}`);

  execFileSync("git", ["clone", "-q", origin, root], { stdio: "ignore" });
  identify(root);
  vi.spyOn(process, "cwd").mockReturnValue(root);
  vi.spyOn(console, "log").mockImplementation(() => {});

  const head = () => sh(origin, "rev-parse", `refs/heads/${branch}`);
  hub.pr = () => ({ head: head(), branch, state: "open", merged: null, url: `https://github.com/acme/web/pull/${PR}` });

  const inStore = <A>(use: (store: StoreLive.Store["Service"]) => Effect.Effect<A, unknown>): Promise<A> =>
    Effect.runPromise(StoreLive.Store.pipe(Effect.flatMap(use), Effect.provide(StoreLive.layer)) as Effect.Effect<A>);
  const rules = rulesOf(defaults);
  const events: ReadonlyArray<Event> = [
    { _tag: "Triaged", doneWhen: ["posts once"] },
    { _tag: "Planned", plan: "Post once", exam: [{ path: FILE, change: "post one time", why: "the owner asked" }] },
    { _tag: "PlanApproved" },
    { _tag: "ExamLanded", pr: PR, sha, files: [FILE] },
  ];
  await inStore((store) =>
    Effect.gen(function* () {
      let kept = yield* store.read(repo, ISSUE, rules);
      for (const event of events) kept = yield* store.append(repo, ISSUE, kept, event, rules);
    }),
  );

  /** Runs a real cirak command on the lane. Answers why it was refused, or null. */
  const cirak = (name: "next" | "resume"): Promise<string | null> =>
    Effect.runPromise(
      (Command.runWith(command, { version: "0.0.0" })([name, "--issue", String(ISSUE)]) as Effect.Effect<void, unknown, never>).pipe(
        Effect.as(null),
        Effect.catchCause((cause) => Effect.succeed(failureLine(cause))),
        Effect.provide(NodeServices.layer),
      ) as Effect.Effect<string | null>,
    );

  return {
    cirak,
    head,
    lane: async () => (await inStore((store) => store.read(repo, ISSUE, rules))).lane,
    /** The person's fix: one commit on the default branch that changes only its `.cirak.toml`. */
    fix: (settings: Settings) => {
      commit(mate, { ".cirak.toml": toml(settings) });
      sh(mate, "push", "-q", "origin", "main");
    },
    /** The commits the right check ran at. */
    checkedAt: () => readFileSync(join(dir, "log"), "utf8").split("\n").filter(Boolean),
  };
};

describe("a stop at the review of the rule changes whose fix is in the default branch's settings", { timeout: 180_000 }, () => {
  it("p1: after the settings are fixed on the default branch, a resume reviews the rule changes with them and the lane goes on to the owner's yes", async () => {
    const right: Settings = { check: "suite", install: null };
    const cases: ReadonlyArray<{ readonly what: string; readonly from: Settings; readonly to: Settings }> = [
      { what: "a check's command with a typo", from: { check: "siute", install: null }, to: right },
      { what: "an install command with a typo", from: { check: "suite", install: "stepu" }, to: { check: "suite", install: "setup" } },
      { what: "no checks set", from: { check: null, install: null }, to: right },
    ];
    for (const { what, from, to } of cases) {
      const w = await world(from);
      // The story so far: the lane stops, over settings that are wrong on the default branch too.
      expect(await w.cirak("next"), what).toBeNull();
      expect((await w.lane())._tag, what).toBe("Parked");
      expect(w.checkedAt(), what).toEqual([]);

      w.fix(to);
      expect(await w.cirak("resume"), what).toBeNull();
      expect(await w.cirak("next"), what).toBeNull();

      const lane = await w.lane();
      expect(lane._tag === "Parked" ? lane.reason : "", what).toBe("");
      expect(lane._tag, what).toBe("AwaitExamOk");
      // The fixed check ran at the commit the owner is asked about.
      expect(w.checkedAt(), what).toContain(w.head());
    }
  });
});
