import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { FetchHttpClient } from "effect/http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { type BasePr, Forge, layer as forgeLayer, type Repo } from "./forge.ts";
import { packIntake, planPrompt } from "./intake.ts";
import type { Event } from "./lane.ts";
import { Lean, type LeanAsk } from "./lean.ts";
import { baseFor, fetchBase, laneRef, textAt, toPublish } from "./local.ts";
import { Store, testLayer } from "./store.ts";
import { baseOf, next, start, type Target } from "./work.ts";

// A lane on another branch (issue #139), where base-lane-start.test.ts does not look: bases that cannot be one, the
// default branch by name, the settings of each side, and what sharing would publish.

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 8;
const LOW = "cirak-139";

let dir = "";
let root = "";
let origin = "";
const sh = (cwd: string, ...args: ReadonlyArray<string>) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (files: Readonly<Record<string, string>>) => {
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
  sh(root, "add", "-A");
  sh(root, "commit", "-q", "-m", Object.keys(files).join());
  return sh(root, "rev-parse", "HEAD");
};

/** Origin has main, and each of LOW and develop one commit ahead of it. `.cirak.toml` holds only a check's name here. */
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-base-edges-"));
  vi.stubEnv("CIRAK_HOME", join(dir, "home"));
  origin = join(dir, "origin.git");
  root = join(dir, "root");
  mkdirSync(root);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  sh(root, "init", "-q", "-b", "main");
  for (const [key, value] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"]] as const) sh(root, "config", key, value);
  sh(root, "remote", "add", "origin", origin);
  commit({ ".cirak.toml": "main-check", "main.ts": "main\n" });
  sh(root, "push", "-q", "origin", "HEAD:main", "HEAD:develop");
  commit({ ".cirak.toml": "low-check", "low.ts": "low\n" });
  sh(root, "push", "-q", "origin", `HEAD:${LOW}`);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

const config: Config = { ...defaults, github: "none", mutation: { ...defaults.mutation, on: false } };
const target = (): Target => ({
  repo,
  issue: ISSUE,
  root,
  config,
  settingsAt: (sha) => ({ ...config, rounds: 7, checks: [{ name: textAt(root, sha, ".cirak.toml")!, run: ["true"] }] }),
});

const world = (pr: BasePr | null = null, branches: ReadonlyArray<string> = ["main", "develop", LOW]) => {
  const writes: Array<string> = [];
  const prompts: Array<string> = [];
  const wrote = (what: string) => Effect.sync(() => void writes.push(what));
  const forge = Forge.of({
    login: () => Effect.succeed("ada"),
    defaultBranch: () => Effect.succeed("main"),
    assignees: () => Effect.sync(() => (writes.includes("assign") ? ["ada"] : [])),
    assign: () => wrote("assign"),
    unassign: () => wrote("unassign"),
    comment: () => Effect.succeed({ url: "https://github.com/c" }),
    setLabel: () => Effect.void,
    issue: () => Effect.succeed({ title: "T", body: "B", open: true, url: "https://github.com/o/r/issues/8", comments: [] }),
    branches: () => Effect.succeed(branches.map((name) => ({ name, sha: "9".repeat(40) }))),
    prFor: () => Effect.succeed(null),
    newestPrFrom: () => Effect.succeed(pr),
  } as unknown as Forge["Service"]);
  const lean = Lean.of({
    run: (ask: LeanAsk) => {
      prompts.push(ask.prompt);
      return Effect.fail({ why: "no model here", kind: "budget", usd: 0, usage: null });
    },
  } as unknown as Lean["Service"]);
  const read = Effect.flatMap(Store, (s) => s.read(repo, ISSUE, rulesOf(config)));
  const keep = (...events: ReadonlyArray<Event>) =>
    Effect.gen(function* () {
      for (const event of events) yield* (yield* Store).append(repo, ISSUE, yield* read, event, rulesOf(config));
    });
  const run = <A>(use: Effect.Effect<A, unknown, Store | Forge | Lean>): Promise<A> =>
    Effect.runPromise(
      use.pipe(
        Effect.provideService(Forge, forge),
        Effect.provideService(Lean, lean),
        Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
      ) as Effect.Effect<A, unknown>,
    );
  const started = (take: Partial<Parameters<typeof start>[2]>) =>
    run(
      Effect.gen(function* () {
        const why = yield* start(target(), "op", { operator: false, issue: null, ...take }).pipe(Effect.match({ onSuccess: () => null, onFailure: (e) => e.why }));
        return { why, events: (yield* read).events, writes };
      }),
    );
  return { prompts, read, keep, run, started };
};

it.each([
  ["a lane's branch whose PR is merged", LOW, { number: 5, state: "merged", into: "main" }, /#5 of cirak-139 is already merged into main/],
  ["a base whose PR was closed", "develop", { number: 6, state: "closed", into: "main" }, /#6 of develop was closed without a merge/],
  ["the issue's own branch", "cirak-8", null, /cirak-8 is this issue's own branch/],
] as const)("%s is refused before the claim, in one line", async (_, base, pr, says) => {
  const { why, events, writes } = await world(pr, ["main", "develop", LOW, "cirak-8"]).started({ base, work: "fresh" });
  expect(why).toMatch(says);
  expect(why).not.toContain("\n");
  expect({ events, writes }).toEqual({ events: [], writes: [] });
});

it("a merged branch that is no lane's and is still there can be a base", async () => {
  const { why, events } = await world({ number: 6, state: "merged", into: "main" }).started({ base: "develop" });
  expect(why).toBeNull();
  expect(baseOf(events)).toBe("develop");
});

it("the default branch's name counts as no flag, also for a lane that has steps", async () => {
  expect(await world().started({ base: "main" })).toMatchObject({ why: null, events: [] });
  const w = world();
  await w.run(
    Effect.gen(function* () {
      yield* w.keep({ _tag: "Triaged", doneWhen: ["x"] });
      yield* start(target(), "op", { operator: false, issue: null, base: "main" });
    }),
  );
});

it("a fresh lane on a base gets a branch of its own and keeps the base", async () => {
  const { events } = await world(null, ["main", LOW, "cirak-8"]).started({ base: LOW, work: "fresh" });
  expect(events).toMatchObject([{ _tag: "Started", branch: "cirak-8-2", base: { branch: LOW, sha: sh(origin, "rev-parse", LOW) } }]);
});

it("the printed command to continue leaves the base out, so it is not refused", async () => {
  const { why } = await world(null, ["main", LOW, "cirak-8"]).started({ base: LOW });
  expect(why).toContain("`cirak operator --issue 8 --continue cirak-8`");
  expect(why).toContain(`\`cirak operator --issue 8 --fresh --base ${LOW}\``);
  expect((await world(null, ["main", LOW, "cirak-8"]).started({ base: LOW, work: { continue: "cirak-8" } })).why).toContain("only one of --base and --continue");
});

it("the checks come from the base, and the reviewer is told those", async () => {
  const w = world();
  const { events } = await w.run(
    Effect.gen(function* () {
      yield* start(target(), "op", { operator: false, issue: null, base: LOW });
      yield* w.keep({ _tag: "Triaged", doneWhen: ["x"] }, { _tag: "Planned", plan: "P" }, { _tag: "PlanApproved" }, { _tag: "Built", summary: "S" });
      yield* Effect.sync(() => sh(root, "update-ref", laneRef(ISSUE), commit({ "own.ts": "own\n" })));
      yield* next(target());
      return yield* w.read;
    }),
  );
  expect(events.find((e) => e._tag === "ChecksPassed")).toMatchObject({ covered: { checks: [{ name: "low-check" }] } });
  expect(w.prompts[0]).toContain("low-check");
  expect(w.prompts[0]).not.toContain("main-check");
});

it("the planner reads the base's files and is told its name, and sharing lists only the lane's own commits", () => {
  const base = baseFor(ISSUE, LOW);
  const pack = packIntake(root, { number: ISSUE, title: "T", body: "B" }, [], undefined, base);
  expect(pack.paths).toContain("low.ts");
  expect(planPrompt(pack, [], null)).toContain(`\`${LOW}\`'s tip`);
  const own = commit({ "own.ts": "own\n" });
  expect(toPublish(root, ISSUE, "cirak-8", own, base).commits).toEqual([own]);
  // Its own ref: the one every other lane shares still holds the default branch.
  expect(fetchBase(root)).toBe(sh(origin, "rev-parse", "main"));
  expect(sh(root, "rev-parse", base.ref)).toBe(sh(origin, "rev-parse", LOW));
});

it("the real GitHub layer reads the newest PR from a branch, in any state", async () => {
  vi.stubEnv("GITHUB_TOKEN", "test-token");
  const asked: Array<URL> = [];
  let found: ReadonlyArray<unknown> = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    asked.push(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url));
    return new Response(JSON.stringify(found), { status: 200, headers: { "content-type": "application/json" } });
  });
  const newest = () =>
    Effect.runPromise(
      Effect.flatMap(Forge, (forge) => forge.newestPrFrom!(repo, LOW)).pipe(Effect.provide(forgeLayer), Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch)),
    );
  expect(await newest()).toBeNull();
  found = [{ number: 5, state: "closed", merged_at: "2027-01-01T00:00:00Z", base: { ref: "main" } }];
  expect(await newest()).toEqual({ number: 5, state: "merged", into: "main" });
  found = [{ number: 6, state: "closed", merged_at: null, base: { ref: "develop" } }];
  expect(await newest()).toEqual({ number: 6, state: "closed", into: "develop" });
  expect(Object.fromEntries(asked[0]!.searchParams)).toMatchObject({ head: `o:${LOW}`, state: "all", sort: "created", direction: "desc" });
});
