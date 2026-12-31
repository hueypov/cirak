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
import { Lean } from "./lean.ts";
import { Store, testLayer } from "./store.ts";
import { branchOf, next, type Target } from "./work.ts";

// Steps that push to an open PR read the assignee again just before the push (issue #180): here someone takes the issue
// right after the read before the step. Git and the store are real; GitHub is a stand-in that lists its writes.

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 180;
const PR = 7;
const REF = `refs/cirak/lane/${ISSUE}`;

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-taken-push-"));
  vi.stubEnv("CIRAK_HOME", join(dir, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (at: string, file: string, text: string): string => {
  writeFileSync(join(at, file), text);
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", file);
  return sh(at, "rev-parse", "HEAD");
};

/** A project whose lane has PR 7 open at `work`, one commit on top of `main`. */
const world = () => {
  const origin = join(dir, "r.git");
  const root = join(dir, "r");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  for (const [key, value] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"]]) sh(root, "config", key!, value!);
  const main = commit(root, "a.ts", "0\n");
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  const config: Config = { ...defaults, prefix: "", github: "none", install: [], checks: [{ name: "ok", run: ["true"] }], mutation: { ...defaults.mutation, on: false } };
  const target: Target = { repo, issue: ISSUE, root, config };
  const branch = `refs/heads/${branchOf(target)}`;
  sh(root, "checkout", "-q", "--detach");
  const work = commit(root, "a.ts", "1\n");
  sh(root, "push", "-q", "origin", `${work}:${branch}`);
  sh(root, "update-ref", REF, work);
  sh(root, "checkout", "-q", "main");
  return { root, target, main, work, onOrigin: () => sh(origin, "rev-parse", branch) };
};
type World = ReturnType<typeof world>;

/** Runs `next` on a lane that holds `events`; bora takes the issue right after the first read of its assignees. */
const takenAfterFirstRead = (w: World, events: ReadonlyArray<Event>) => {
  const writes: Array<string> = [];
  let reads = 0;
  const forge = Forge.of({
    login: () => Effect.succeed("ada"),
    assignees: () => Effect.sync(() => (++reads === 1 ? ["ada"] : ["bora"])),
    issueEnd: () => Effect.succeed({ open: true, merged: null }),
    pr: () => Effect.sync(() => ({ head: w.onOrigin(), branch: branchOf(w.target), state: "open", merged: null, url: "" })),
    comment: () => Effect.sync(() => (writes.push("comment"), { url: "https://github.com/o/r" })),
    setLabel: () => Effect.sync(() => void writes.push("setLabel")),
  } as unknown as Forge["Service"]);
  const rules = rulesOf(w.target.config);
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      let kept = yield* store.read(repo, ISSUE, rules);
      for (const event of events) kept = yield* store.append(repo, ISSUE, kept, event, rules);
      const step = kept.lane._tag;
      const refused = yield* next(w.target).pipe(Effect.flip);
      const after = yield* store.read(repo, ISSUE, rules);
      return { step, why: String((refused as { readonly why?: unknown }).why), after, writes };
    }).pipe(Effect.provideService(Forge, forge), Effect.provideService(Lean, {} as Lean["Service"]), Effect.provide(layer)) as Effect.Effect<
      { step: string; why: string; after: { lane: { _tag: string }; events: ReadonlyArray<Event> }; writes: ReadonlyArray<string> },
      unknown
    >,
  );
};

const built: ReadonlyArray<Event> = [{ _tag: "Triaged", doneWhen: ["one"] }, { _tag: "Planned", plan: "One" }, { _tag: "PlanApproved" }, { _tag: "Built", pr: PR }];

it("main is not taken into the PR of an issue someone took as the checks began", async () => {
  const w = world();
  commit(w.root, "b.ts", "main moved\n");
  sh(w.root, "push", "-q", "origin", "main");
  const got = await takenAfterFirstRead(w, built);
  expect(got.step).toBe("Check");
  expect(got.why).toContain("@bora");
  expect(got.after.lane._tag).toBe("Check");
  expect(got.after.events).toHaveLength(built.length);
  expect(w.onOrigin()).toBe(w.work);
  expect(got.writes).toEqual([]);
});

it("files put back on the PR of an issue someone took are not pushed, and stay on this machine", async () => {
  const w = world();
  const events: ReadonlyArray<Event> = [
    ...built,
    { _tag: "ChecksFailed", sha: w.work, output: "red" },
    { _tag: "Fixed", summary: "changed a test", touched: { files: ["a.ts"], from: w.main } },
    { _tag: "TouchedRedo", note: "fix the work instead" },
  ];
  const got = await takenAfterFirstRead(w, events);
  expect(got.step).toBe("PutBack");
  expect(got.why).toContain("@bora");
  expect(got.after.lane._tag).toBe("PutBack");
  expect(got.after.events).toHaveLength(events.length);
  expect(w.onOrigin()).toBe(w.work);
  expect(sh(w.root, "show", `${REF}:a.ts`)).toBe("0");
  expect(got.writes).toEqual([]);
});
