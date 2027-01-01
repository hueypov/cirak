import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { afterEach, describe, expect, it, vi } from "vitest";

// A teammate changes or moves a rule file on the default branch while a lane's rule changes wait on their PR (issue #217).
// The `cirak next` command, git, the store and the checks are real. GitHub and the models are stand-ins, and origin is a
// bare folder on this machine.

type PrNow = { readonly head: string; readonly branch: string; readonly state: "open"; readonly merged: null; readonly url: string };

const hub = vi.hoisted(() => {
  const unset = (): never => {
    throw new Error("no world in this test");
  };
  return {
    /** The one rule file of the world in use. */
    file: "",
    pr: unset as () => PrNow,
    merge: unset as (sha: string) => string,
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
    merge: (_repo: unknown, ready: { readonly sha: string }) => E.sync(() => hub.merge(ready.sha)),
  };
  return { ...actual, layer: Layer.succeed(actual.Forge, fake as never) };
});

// The reviewer passes the one line it judges. The writer hands back the one rule file.
vi.mock("./lean.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lean.ts")>();
  const { Effect: E, Layer } = await import("effect");
  const fake = {
    run: (ask: { readonly form: unknown }) =>
      E.sync(() => {
        const { properties } = ask.form as { readonly properties: Readonly<Record<string, unknown>> };
        const form =
          "rows" in properties
            ? {
                rows: [{ id: "c1", grade: "pass", where: [{ file: hub.file, first: 1, last: 1 }], says: "read the changed line", limit: null }],
                findings: [],
                skipped: [],
                gaps: [],
              }
            : { files: [{ path: hub.file, text: "export const rule = () => 2;\n" }] };
        return { session: "s1", form, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 };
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
import type { Event } from "./lane.ts";
import * as StoreLive from "./store.ts";

const repo = { owner: "acme", name: "web" };
const ISSUE = 8;
const PR = 7;
const CHECK = { name: "rules-suite", run: ["true"] };

const made: Array<string> = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** The repo's own settings, so this machine's cannot hide the fault. */
const settle = (at: string) => {
  for (const [key, value] of [
    ["user.email", "t@t"],
    ["user.name", "t"],
    ["commit.gpgsign", "false"],
    ["core.autocrlf", "false"],
    ["core.quotePath", "true"],
    ["diff.renames", "true"],
  ] as const)
    sh(at, "config", key, value);
};

const write = (at: string, path: string, text: string) => {
  mkdirSync(dirname(join(at, path)), { recursive: true });
  writeFileSync(join(at, path), text);
};

const commit = (at: string): string => {
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", "rules");
  return sh(at, "rev-parse", "HEAD");
};

/** `review`: the lane is at the review of its rule changes. `merge`: at their merge, after the owner's yes. */
type Place = "review" | "merge";
const PLACES: ReadonlyArray<Place> = ["review", "merge"];

/** A lane whose change to the rule file `file` is on PR 7, one commit on top of the default branch. */
const world = async (place: Place, file: string) => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-exam-names-"));
  made.push(dir);
  mkdirSync(join(dir, "owner"));
  vi.stubEnv("HOME", join(dir, "owner"));
  vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
  vi.stubEnv("CIRAK_HOME", join(dir, "cirak"));

  // The origin's path names github.com/acme/web, so the folder reads as that repo.
  const origin = join(dir, "github.com", "acme", "web.git");
  const mate = join(dir, "mate");
  const root = join(dir, "root");
  mkdirSync(dirname(origin), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", mate]);
  settle(mate);
  sh(mate, "remote", "add", "origin", origin);
  write(mate, file, "export const rule = () => 0;\n");
  write(mate, "docs/notes.md", "first\n");
  write(
    mate,
    ".cirak.toml",
    ["[checks]", 'github = "none"', "within = 60", "", "[[checks.run]]", `name = ${JSON.stringify(CHECK.name)}`, `run = ${JSON.stringify(CHECK.run)}`, ""].join("\n"),
  );
  commit(mate);
  sh(mate, "push", "-q", "origin", "main");

  const branch = `cirak-${ISSUE}-rules`;
  sh(mate, "checkout", "-q", "-b", branch);
  write(mate, file, "export const rule = () => 1;\n");
  const sha = commit(mate);
  sh(mate, "push", "-q", "origin", branch);
  sh(mate, "checkout", "-q", "main");
  // As GitHub does, the PR's own ref follows its branch.
  sh(origin, "symbolic-ref", `refs/pull/${PR}/head`, `refs/heads/${branch}`);

  execFileSync("git", ["clone", "-q", origin, root], { stdio: "ignore" });
  settle(root);
  vi.spyOn(process, "cwd").mockReturnValue(root);
  vi.spyOn(console, "log").mockImplementation(() => {});

  const merges: Array<string> = [];
  hub.file = file;
  hub.merge = (at) => {
    merges.push(at);
    return "c".repeat(40);
  };
  hub.pr = () => ({
    head: sh(origin, "rev-parse", `refs/heads/${branch}`),
    branch,
    state: "open",
    merged: null,
    url: `https://github.com/acme/web/pull/${PR}`,
  });

  const inStore = <A>(use: (store: StoreLive.Store["Service"]) => Effect.Effect<A, unknown>): Promise<A> =>
    Effect.runPromise(StoreLive.Store.pipe(Effect.flatMap(use), Effect.provide(StoreLive.layer)) as Effect.Effect<A>);
  const rules = rulesOf(defaults);
  const events: ReadonlyArray<Event> = [
    { _tag: "Triaged", doneWhen: ["posts once"] },
    { _tag: "Planned", plan: "Post once", exam: [{ path: file, change: "post one time", why: "the owner asked" }] },
    { _tag: "PlanApproved" },
    { _tag: "ExamLanded", pr: PR, sha, files: [file] },
    ...(place === "merge"
      ? ([
          { _tag: "ExamReviewed", sha, clean: true, covered: { install: [], checks: [CHECK] } },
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

  return {
    mate,
    merges,
    /** The teammate's work in `mate`, as one commit on origin's default branch. */
    land: () => {
      commit(mate);
      sh(mate, "push", "-q", "origin", "main");
    },
    /** Runs the real `cirak next` once, and answers the events it saved. */
    next: async (): Promise<ReadonlyArray<Event>> => {
      const refused = await Effect.runPromise(
        (Command.runWith(command, { version: "0.0.0" })(["next", "--issue", String(ISSUE)]) as Effect.Effect<void, unknown, never>).pipe(
          Effect.as(null),
          Effect.catchCause((cause) => Effect.succeed(failureLine(cause))),
          Effect.provide(NodeServices.layer),
        ) as Effect.Effect<string | null>,
      );
      expect(refused).toBeNull();
      const kept = await inStore((store) => store.read(repo, ISSUE, rules));
      return kept.events.slice(events.length);
    },
  };
};

/** The note of each time the rule changes went back to their writer. */
const sentBack = (events: ReadonlyArray<Event>) => events.flatMap((e) => (e._tag === "ExamRedo" ? [e.note] : []));

describe("a rule file the default branch touched while the rule changes wait on their PR", { timeout: 180_000 }, () => {
  it("p1: a changed rule file with a non-ASCII name sends the rule changes back to their writer, named as on disk", async () => {
    const file = "src/règles.ts";
    for (const place of PLACES) {
      const w = await world(place, file);
      write(w.mate, file, "export const rule = () => 5;\n");
      w.land();
      const notes = sentBack(await w.next());
      expect(notes, place).toHaveLength(1);
      expect(notes[0], place).toContain(file);
      expect(w.merges, place).toEqual([]);
    }
  });

  it("p3: a rule file moved with its text unchanged sends the rule changes back to their writer, with its old name", async () => {
    const file = "src/rules.ts";
    for (const place of PLACES) {
      const w = await world(place, file);
      mkdirSync(join(w.mate, "lib"));
      sh(w.mate, "mv", file, "lib/limits.ts");
      w.land();
      const notes = sentBack(await w.next());
      expect(notes, place).toHaveLength(1);
      expect(notes[0], place).toContain(file);
      expect(w.merges, place).toEqual([]);
    }
  });
});
