import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { FetchHttpClient } from "effect/http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaults, rulesOf } from "./config.ts";
import { Forge, layer as forgeLayer, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Store, testLayer } from "./store.ts";
import { branchOf, start, type Target } from "./work.ts";

// The start's choice (issue #181), where work-start-choice.test.ts does not look: flags that do not fit, and how the
// branches are read from GitHub. No git is needed: a start only asks GitHub.

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 8;
const ME = "ada-signed-in";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-choice-edges-"));
  vi.stubEnv("CIRAK_HOME", join(dir, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

/** One start after these kept events, with these branches on GitHub: its refusal or null, and the lane's events after it. */
const started = (take: Parameters<typeof start>[2], branches: ReadonlyArray<string>, before: ReadonlyArray<Event> = [], id: string | null = "op") => {
  const t: Target = { repo, issue: ISSUE, root: dir, config: { ...defaults, prefix: "ada/" } };
  const rules = rulesOf(t.config);
  const forge = Forge.of({
    login: () => Effect.succeed(ME),
    assignees: () => Effect.succeed([ME]),
    assign: () => Effect.void,
    unassign: () => Effect.void,
    comment: () => Effect.succeed({ url: "https://github.com/o/r/issues/8#issuecomment-1" }),
    setLabel: () => Effect.void,
    branches: () => Effect.succeed(branches.map((name) => ({ name, sha: "9".repeat(40) }))),
    prFor: () => Effect.succeed(null),
  } as unknown as Forge["Service"]);
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      for (const event of before) yield* store.append(repo, ISSUE, yield* store.read(repo, ISSUE, rules), event, rules);
      const got = yield* start(t, id, take).pipe(Effect.result);
      const { events } = yield* store.read(repo, ISSUE, rules);
      return { why: got._tag === "Failure" ? got.failure.why : null, events, branch: branchOf(t, events) };
    }).pipe(
      Effect.provideService(Forge, forge),
      Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
    ),
  );
};
const PLAIN = { operator: false, issue: null };

it("--fresh with no old branch just starts, under the issue's first name", async () => {
  expect(await started({ ...PLAIN, work: "fresh" }, ["main"])).toEqual({ why: null, events: [], branch: "ada/cirak-8" });
});

it("--fresh on a lane that has steps is refused, and the lane is unchanged", async () => {
  const triaged: Event = { _tag: "Triaged", doneWhen: ["drafts are kept"] };
  const { why, events } = await started({ ...PLAIN, work: "fresh" }, ["cirak-8"], [triaged]);
  expect(why).toMatch(/only for a new lane\. Run it without them: cirak operator --issue 8$/);
  expect(events).toEqual([triaged]);
});

it("with only an old rule-change branch, a start by hand asks nothing and gets a branch of its own", async () => {
  expect(await started(PLAIN, ["bora/cirak-8-rules"], [], null)).toMatchObject({ why: null, branch: "ada/cirak-8-2" });
});

it("the next number is above every lane's, so the newest lane has the highest", async () => {
  expect(await started({ ...PLAIN, work: "fresh" }, ["cirak-8", "cirak-8-3-rules", "cirak-80-7"])).toMatchObject({ why: null, branch: "ada/cirak-8-4" });
});

it("a branch name the shell would run is quoted in the printed command", async () => {
  const { why } = await started(PLAIN, ["$(id)/cirak-8"]);
  expect(why).toContain("--continue '$(id)/cirak-8'");
});

it("the real GitHub layer lists every page of branches, and says whether the repo is public", async () => {
  vi.stubEnv("GITHUB_TOKEN", "test-token");
  const all = Array.from({ length: 101 }, (_, i) => ({ name: `b${i}`, commit: { sha: "9".repeat(40), url: "https://x" }, protected: false }));
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const page = Number(url.searchParams.get("page"));
    const body = url.pathname.endsWith("/branches") ? all.slice((page - 1) * 100, page * 100) : { full_name: "o/r", default_branch: "main", private: true };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  const got = await Effect.runPromise(
    Effect.gen(function* () {
      const forge = yield* Forge;
      return { branches: yield* forge.branches!(repo), open: yield* forge.isPublic!(repo) };
    }).pipe(Effect.provide(forgeLayer), Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch)),
  );
  expect(got.branches).toHaveLength(101);
  expect(got.branches[100]).toEqual({ name: "b100", sha: "9".repeat(40) });
  expect(got.open).toBe(false);
});
