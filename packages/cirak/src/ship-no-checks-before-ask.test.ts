import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaults, rulesOf, type Config } from "./config.ts";
import { Forge, ForgeError, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean, LeanError } from "./lean.ts";
import { NO_CHECKS } from "./ready.ts";
import { Store, testLayer } from "./store.ts";
import { next, type Target } from "./work.ts";

const git = (cwd: string, ...args: ReadonlyArray<string>): string => {
  const done = spawnSync("git", ["-C", cwd, "-c", "user.name=cirak-test", "-c", "user.email=cirak-test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
  });
  if (done.status !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`);
  return done.stdout.trim();
};

const repo: Repo = { owner: "cirak-test-fake", name: "ship-no-checks" };
const issue = 987_654;
const pr = 7;

let dir = "";
let root = "";
let sha = "";
let oldHome: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-ship-no-checks-"));
  oldHome = process.env.CIRAK_HOME;
  process.env.CIRAK_HOME = join(dir, "home");
  mkdirSync(process.env.CIRAK_HOME, { recursive: true });

  const origin = join(dir, "origin.git");
  mkdirSync(origin);
  git(origin, "init", "--quiet", "--bare", "-b", "main");

  root = join(dir, "root");
  mkdirSync(root);
  git(root, "init", "--quiet", "-b", "main");
  writeFileSync(join(root, "README.md"), "# a repo with no workflows\n");
  git(root, "add", "README.md");
  git(root, "commit", "--quiet", "-m", "start");
  git(root, "remote", "add", "origin", origin);
  git(root, "push", "--quiet", "origin", "main");

  // The lane's head changes a file the exam judges, so the merge needs the owner's yes.
  git(root, "checkout", "--quiet", "-b", `cirak-${issue}`);
  writeFileSync(join(root, "judged.txt"), "a rule\n");
  git(root, "add", "judged.txt");
  git(root, "commit", "--quiet", "-m", "change what judges the work");
  sha = git(root, "rev-parse", "HEAD");
});

afterAll(() => {
  if (oldHome === undefined) delete process.env.CIRAK_HOME;
  else process.env.CIRAK_HOME = oldHome;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const forgeLayer = () =>
  Layer.succeed(
    Forge,
    Forge.of({
      canonical: (r: Repo) => Effect.succeed(r),
      defaultBranch: () => Effect.succeed("main"),
      prFor: () => Effect.succeed(pr),
      issue: () => Effect.succeed({ title: "t", body: "b", url: "https://example.invalid/1", open: true }),
      issues: () => Effect.succeed([]),
      comment: () => Effect.void,
      closeIssue: () => Effect.void,
      setLabel: () => Effect.void,
      pr: () => Effect.succeed({ url: "https://example.invalid/pr/7", head: sha, branch: `cirak-${issue}`, state: "open" as const, merged: null }),
      login: () => Effect.succeed("cirak-bot"),
      reviews: () => Effect.succeed([]),
      checkRuns: () => Effect.succeed([]),
      merge: () => Effect.fail(new ForgeError({ operation: "merge", why: "the test forge never merges" })),
    } as never),
  );

const leanLayer = Layer.succeed(
  Lean,
  Lean.of({ run: () => Effect.fail(new LeanError({ kind: "failed", why: "no agent runs in this test" } as never)) }),
);

describe("Ship on a head with no GitHub checks", () => {
  it("stops with the no-checks reason before asking the owner to approve the merge", async () => {
    const config: Config = { ...defaults, exam: ["judged.txt"] };
    const t: Target = { repo, issue, root, config };
    const rules = rulesOf(config);
    const toShip: ReadonlyArray<Event> = [
      { _tag: "Triaged", doneWhen: ["a rule is added"] },
      { _tag: "Planned", plan: "Add judged.txt" },
      { _tag: "PlanApproved" },
      { _tag: "Built", pr },
      { _tag: "ChecksPassed", sha },
      { _tag: "ReviewPassed", sha, judged: [{ id: "c1", version: 1 }] },
    ] as ReadonlyArray<Event>;

    const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), forgeLayer(), leanLayer);
    const { shipping, events } = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* Store;
        let kept = yield* store.read(repo, issue, rules);
        for (const event of toShip) kept = yield* store.append(repo, issue, kept, event, rules);
        const shipping = kept.lane._tag;
        yield* Effect.exit(next(t));
        return { shipping, events: yield* store.history(repo, issue) };
      }).pipe(Effect.provide(layer)) as Effect.Effect<{ shipping: string; events: ReadonlyArray<Event> }, unknown, never>,
    );

    expect(shipping, "the seeded lane is at Ship").toBe("Ship");
    const after = events.slice(toShip.length);
    expect(
      after.map((e) => e._tag),
      "the owner is not asked for a merge yes that cannot lead to a merge",
    ).not.toContain("MergeAsked");
    const stuck = after.find((e) => e._tag === "Stuck") as { readonly reason: string } | undefined;
    expect(stuck, "the lane stops").toBeDefined();
    expect(stuck!.reason).toContain(NO_CHECKS);
  }, 60_000);
});
