import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Store, testLayer } from "./store.ts";
import { built, next, say, start, status, type Target } from "./work.ts";

// The text of a PR that was there before the lane (issue #181), when the lane that continues it had nothing left to
// build. Git is real, with a bare origin; GitHub is a stand-in that keeps the PR's text.

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 8;
const BRANCH = "ada/cirak-8";
const PR = 7;
const OLD_TEXT = "Ada's drafts: a post is kept on disk until it is sent.\n\nCloses #8\n";
const config: Config = { ...defaults, prefix: "", github: "none", install: [], checks: [], ship: { ...defaults.ship, ask: true }, mutation: { ...defaults.mutation, on: false } };
const rules = rulesOf(config);

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-continue-pr-text-"));
  vi.stubEnv("CIRAK_HOME", join(dir, "cirak-home"));
  vi.stubEnv("HOME", join(dir, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: ReadonlyArray<string>) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (at: string, file: string) => {
  writeFileSync(join(at, file), file);
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", file);
  return sh(at, "rev-parse", "HEAD");
};

/** What a PR's text says about the work: all before the part on the plan, without headings and the closing line. */
const descriptionIn = (text: string): string =>
  text
    .split("## Where this left the plan")[0]!
    .split("\n")
    .filter((line) => !/^\s*(#|Closes #)/.test(line))
    .join("\n")
    .trim();

it("a continued lane that goes on with nothing new built leaves the open PR with a real description", { timeout: 60_000 }, async () => {
  // Ada's branch has all the work, and main moved on after it.
  const origin = join(dir, "origin.git");
  const root = join(dir, "root");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, root], { stdio: "ignore" });
  for (const [key, value] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"]]) sh(root, "config", key!, value!);
  sh(root, "checkout", "-q", "-B", "main");
  commit(root, "main.ts");
  sh(root, "push", "-q", "origin", "main");
  sh(root, "checkout", "-q", "--detach");
  const old = commit(root, "drafts.ts");
  sh(root, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
  sh(root, "checkout", "-q", "main");
  commit(root, "moved.ts");
  sh(root, "push", "-q", "origin", "main");

  // The first builder's copy: Ada's commit with main merged in, and nothing else.
  const copy = join(dir, "copy");
  sh(root, "worktree", "add", "-q", "--detach", copy, old);
  sh(copy, "merge", "-q", "--no-edit", "main");
  const merged = sh(copy, "rev-parse", "HEAD");

  let text = OLD_TEXT;
  const forge = Forge.of({
    login: () => Effect.succeed("bora"),
    defaultBranch: () => Effect.succeed("main"),
    issue: () => Effect.succeed({ title: "Posts", body: "", open: true, url: "https://github.com/acme/web/issues/8", comments: [] }),
    assignees: () => Effect.succeed(["bora"]),
    assign: () => Effect.void,
    unassign: () => Effect.void,
    comment: () => Effect.succeed({ url: "https://github.com/acme/web/issues/8#issuecomment-1" }),
    setLabel: () => Effect.void,
    branches: () => Effect.succeed([{ name: BRANCH, sha: old }]),
    prFor: () => Effect.succeed(PR),
    editPr: (_: Repo, n: number, body: string) =>
      Effect.sync(() => {
        if (n === PR) text = body;
      }),
    pr: () => Effect.sync(() => ({ url: "u", head: sh(origin, "rev-parse", BRANCH), branch: BRANCH, state: "open", merged: null, body: text })),
  } as unknown as Forge["Service"]);

  const target: Target = { repo, issue: ISSUE, root, config };
  const report = { summary: "The posts were already complete", deviations: [], notes: [] } as unknown as Parameters<typeof built>[2];
  const keep = (events: ReadonlyArray<Event>) =>
    Effect.gen(function* () {
      const store = yield* Store;
      for (const event of events) yield* store.append(repo, ISSUE, yield* store.read(repo, ISSUE, rules), event, rules);
    });

  const lane = Effect.gen(function* () {
    yield* start(target, "op", { operator: false, issue: null, work: { continue: BRANCH } });
    yield* keep([{ _tag: "Triaged", doneWhen: ["posts work"] }, { _tag: "Planned", plan: "Finish" }, { _tag: "PlanApproved" }]);
    const parked = yield* built(target, copy, report);
    yield* say(target, "approve");
    yield* keep([{ _tag: "ChecksPassed", sha: merged }, { _tag: "ReviewPassed", sha: merged }]);
    yield* Effect.exit(next(target) as Effect.Effect<unknown, unknown, Store | Forge>);
    return { parked, events: (yield* status(target)).events };
  });
  const { parked, events } = await Effect.runPromise(
    lane.pipe(Effect.provideService(Forge, forge), Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})])))) as Effect.Effect<
      { readonly parked: { readonly _tag: string }; readonly events: ReadonlyArray<Event> },
      unknown
    >,
  );

  // The lane took the path in question, and its work is on the PR that was there.
  expect(parked).toMatchObject({ _tag: "Parked", goOn: true });
  expect(events).toContainEqual(expect.objectContaining({ _tag: "Published", pr: PR }));
  expect(sh(origin, "rev-parse", BRANCH)).toBe(merged);

  expect(descriptionIn(text), `the PR's text is now:\n${text}`).not.toBe("");
});
