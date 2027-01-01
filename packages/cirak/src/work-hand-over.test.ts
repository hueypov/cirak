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
import { Store, testLayer } from "./store.ts";
import { built, claim, next, start, type Target } from "./work.ts";

// Bora takes an issue over from Ada (issue #204): the command a held lock prints, and the stop when Ada pushes
// meanwhile. Git is real, with a bare origin; GitHub is a stand-in.

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 8;
const ADA = "ada-first";
const BORA = "bora-second";
const CEM = "cem-third";
const BRANCH = "ada/cirak-8";
const EARLIER = "earlier-operator";
const config: Config = { ...defaults, prefix: "", github: "none", install: [], checks: [], ship: { ...defaults.ship, ask: true }, mutation: { ...defaults.mutation, on: false } };
const rules = rulesOf(config);

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-hand-over-"));
  vi.stubEnv("CIRAK_HOME", join(dir, "cirak-home"));
  vi.stubEnv("HOME", join(dir, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (at: string, file: string): string => {
  writeFileSync(join(at, file), file);
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", file);
  return sh(at, "rev-parse", "HEAD");
};
const identify = (at: string) => {
  for (const [key, value] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"]] as const) sh(at, "config", key, value);
};

/** An origin with main and Ada's branch of one commit, her clone at that commit, and Bora's clone. */
const world = () => {
  const origin = join(dir, "origin.git");
  const ada = join(dir, "ada");
  const root = join(dir, "bora");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", ada]);
  identify(ada);
  commit(ada, "main.ts");
  sh(ada, "remote", "add", "origin", origin);
  sh(ada, "push", "-q", "origin", "main");
  sh(ada, "checkout", "-q", "--detach");
  const old = commit(ada, "drafts.ts");
  sh(ada, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
  execFileSync("git", ["clone", "-q", origin, root]);
  identify(root);
  const target: Target = { repo, issue: ISSUE, root, config };
  return { origin, ada, root, old, target };
};
type World = ReturnType<typeof world>;

/** GitHub, as Bora sees it. */
const github = (w: World, assigned: ReadonlyArray<string> = [ADA]) => {
  let assignees = [...assigned];
  const tip = () => sh(w.origin, "rev-parse", `refs/heads/${BRANCH}`);
  const forge = Forge.of({
    login: () => Effect.succeed(BORA),
    canonical: (r: Repo) => Effect.succeed(r),
    defaultBranch: () => Effect.succeed("main"),
    issue: () => Effect.succeed({ title: "Posts", body: "Posts work", open: true, url: "https://github.com/acme/web/issues/8", comments: [] }),
    issueEnd: () => Effect.succeed({ open: true, merged: null }),
    branches: () => Effect.sync(() => [{ name: BRANCH, sha: tip() }]),
    assignees: () => Effect.sync(() => [...assignees]),
    assign: (_: Repo, __: number, login: string) => Effect.sync(() => void (assignees = [...new Set([...assignees, login])])),
    unassign: (_: Repo, __: number, logins: ReadonlyArray<string>) => Effect.sync(() => void (assignees = assignees.filter((a) => !logins.includes(a)))),
    comment: () => Effect.succeed({ url: "https://github.com/acme/web/issues/8#issuecomment-1" }),
    setLabel: () => Effect.void,
    prFor: () => Effect.succeed(7),
    editPr: () => Effect.void,
    pr: () => Effect.sync(() => ({ url: "https://github.com/acme/web/pull/7", head: tip(), branch: BRANCH, state: "open", merged: null })),
  } as unknown as Forge["Service"]);
  return { forge, assignees: () => [...assignees] };
};

/** Runs `use` on a fresh store. */
const run = <A>(hub: ReturnType<typeof github>, use: Effect.Effect<A, unknown, Store | Forge>): Promise<A> =>
  Effect.runPromise(
    use.pipe(
      Effect.provideService(Forge, hub.forge),
      Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
    ) as Effect.Effect<A, unknown>,
  );

type Take = Parameters<typeof start>[2];

/** The flags of the command a refusal ends in, and their values. */
const commandIn = (refusal: string | null) => {
  const command = /cirak operator\b.*$/.exec(refusal ?? "")?.[0].replace(/[`.]+$/, "") ?? "";
  expect(command, `a command in: ${refusal}`).not.toBe("");
  const has = (flag: string) => new RegExp(`\\s--${flag}(?=[\\s=]|$)`).test(command);
  const value = (flag: string) => new RegExp(`\\s--${flag}[ =]'?([^\\s']+)`).exec(command)?.[1] ?? null;
  return {
    takeOver: has("take-over"),
    issue: value("issue"),
    fresh: has("fresh"),
    continue: value("continue"),
    takeIssue: (value("take-issue")?.split(",") ?? []).map((name) => name.replace(/^@/, "")).sort(),
  };
};

describe("a take-over between two people", { timeout: 60_000 }, () => {
  it("p5: when another operator holds the lock, the printed command keeps --take-issue, --fresh and --continue as given and adds --take-over", async () => {
    const w = world();
    const works: ReadonlyArray<Take["work"]> = [undefined, "fresh", { continue: BRANCH }];
    for (const people of [null, [ADA], [ADA, CEM]])
      for (const work of works) {
        // A start with none of these flags is not this Property's case.
        if (people === null && work === undefined) continue;
        const label = JSON.stringify({ people, work });
        const hub = github(w, people ?? []);
        const refusal = await run(
          hub,
          Effect.gen(function* () {
            yield* claim(w.target, EARLIER, false);
            const got = yield* start(w.target, "bora-operator", { operator: false, issue: people, ...(work !== undefined && { work }) }).pipe(Effect.result);
            return got._tag === "Failure" ? got.failure.why : null;
          }),
        );
        expect(refusal, label).toMatch(/another operator/i);
        expect(commandIn(refusal), label).toEqual({
          takeOver: true,
          issue: String(ISSUE),
          fresh: work === "fresh",
          continue: typeof work === "object" ? work.continue : null,
          takeIssue: [...(people ?? [])].sort(),
        });
      }
  });

  it("p6: when another operator gets the lock only after the issue is claimed and the choice is saved, the printed command has --take-over and none of the used flags", async () => {
    const w = world();
    const hub = github(w);
    const { refusal, events } = await run(
      hub,
      Effect.gen(function* () {
        const store = yield* Store;
        let chosen = false;
        /** The lane is free until the start has saved its choice, and another operator's from then on. */
        const heldLater = Store.of({
          ...store,
          append: (r, n, kept, event, by) =>
            store.append(r, n, kept, event, by).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (event._tag === "Started") chosen = true;
                }),
              ),
            ),
          lease: (r, n) =>
            Effect.suspend(() => (chosen ? Effect.succeed({ lease: { holder: EARLIER, until: Date.now() + 60_000, fence: 1 }, rev: 1 }) : store.lease(r, n))),
        });
        const got = yield* start(w.target, "bora-operator", { operator: false, issue: [ADA], work: { continue: BRANCH } }).pipe(
          Effect.provideService(Store, heldLater),
          Effect.result,
        );
        return { refusal: got._tag === "Failure" ? got.failure.why : null, events: (yield* store.read(repo, ISSUE, rules)).events };
      }),
    );
    // The case is the one meant: the flags did their work before the refusal.
    expect(hub.assignees()).toEqual([BORA]);
    expect(events).toMatchObject([{ _tag: "Started", branch: BRANCH, from: { sha: w.old } }]);
    expect(refusal).toMatch(/another operator/i);
    expect(commandIn(refusal)).toEqual({ takeOver: true, issue: String(ISSUE), fresh: false, continue: null, takeIssue: [] });
  });

  it("p7: when someone pushes to the continued branch before the lane publishes, the lane parks and says so, with the branch and where both sides' commits are", async () => {
    const w = world();
    const report = { summary: "Finished the posts", deviations: [], notes: [] } as unknown as Parameters<typeof built>[2];
    const copy = join(dir, "copy");
    let mine = "";
    let theirs = "";
    const lane = await run(
      github(w),
      Effect.gen(function* () {
        const store = yield* Store;
        const keep = (events: ReadonlyArray<Event>) =>
          Effect.gen(function* () {
            for (const event of events) yield* store.append(repo, ISSUE, yield* store.read(repo, ISSUE, rules), event, rules);
          });
        yield* start(w.target, "bora-operator", { operator: false, issue: [ADA], work: { continue: BRANCH } });
        yield* keep([{ _tag: "Triaged", doneWhen: ["posts work"] }, { _tag: "Planned", plan: "Finish the posts" }, { _tag: "PlanApproved" }]);
        sh(w.root, "worktree", "add", "-q", "--detach", copy, w.old);
        mine = commit(copy, "built.ts");
        yield* built(w.target, copy, report);
        yield* keep([{ _tag: "ChecksPassed", sha: mine }, { _tag: "ReviewPassed", sha: mine }]);
        expect((yield* store.read(repo, ISSUE, rules)).lane._tag).toBe("Publish");

        theirs = commit(w.ada, "late.ts");
        sh(w.ada, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
        yield* Effect.exit(next(w.target) as Effect.Effect<unknown, unknown, Store | Forge>);
        return (yield* store.read(repo, ISSUE, rules)).lane;
      }),
    );
    expect(sh(w.origin, "rev-parse", `refs/heads/${BRANCH}`)).toBe(theirs);
    expect(lane._tag).toBe("Parked");
    const reason = lane._tag === "Parked" ? lane.reason : "";
    expect(reason).toMatch(/\b(someone|somebody)\b.*\bpushed\b/i);
    expect(reason).toContain(BRANCH);
    // Each place it names is read in Bora's own clone.
    const places = (reason.match(/refs\/[\w/-]+/g) ?? []).map((ref) => sh(w.root, "rev-parse", ref));
    expect(places).toEqual(expect.arrayContaining([mine, theirs]));
  });
});
