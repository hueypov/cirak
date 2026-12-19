import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer } from "effect";
import { expect, it, vi } from "vitest";
import { defaults, rulesOf, type Config } from "./config.ts";
import { Forge, ForgeError } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean } from "./lean.ts";
import { checkHead, type LocalRun } from "./local-checks.ts";
import { Store, testLayer } from "./store.ts";
import * as Work from "./work.ts";

// Keep main current and a workflow present, so a hosted fallback would read checks.
vi.mock("./local.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./local.ts")>(),
  fetchBase: () => "b".repeat(40),
  baseTip: () => "b".repeat(40),
  testedOn: () => "b".repeat(40),
  onBase: () => true,
  committed: () => null,
  changedFiles: () => ["src/parser.ts"],
  diffOf: () => "",
  sweep: () => 0,
}));
vi.mock("./logs.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./logs.ts")>(),
  childSpends: () => [],
}));
vi.mock("./local-checks.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./local-checks.ts")>(),
  checkHead: vi.fn(),
}));

const repo = { owner: "acme", name: "parser" };
const issue = 78;
const pr = 7;
const sha = "a".repeat(40);
const merged = "c".repeat(40);
type Gate = "Ship" | "ExamMerge";

const history = (gate: Gate): ReadonlyArray<Event> => {
  const triage: Event = { _tag: "Triaged", doneWhen: ["Preserve every line"] };
  if (gate === "ExamMerge") return [
    triage,
    { _tag: "Planned", plan: "Update the parser rules", exam: [{ path: "AGENTS.md", change: "Require line preservation", why: "Keep the parser contract" }] },
    { _tag: "PlanApproved" },
    { _tag: "ExamLanded", pr, sha, files: ["AGENTS.md"] },
    { _tag: "ExamReviewed", sha },
    { _tag: "ExamApproved" },
  ];
  return [
    triage,
    { _tag: "Planned", plan: "Preserve lines in the parser" },
    { _tag: "PlanApproved" },
    { _tag: "Built", pr },
    { _tag: "ChecksPassed", sha },
    { _tag: "ReviewPassed", sha, judged: [{ id: "c1", version: 1 }] },
  ];
};

it("p1: both local merge gates accept verified green, skip GitHub under none, wait without fallback and stop on unreadable evidence", async () => {
  const root = mkdtempSync(join(tmpdir(), "cirak-local-gates-"));
  try {
    for (const gate of ["Ship", "ExamMerge"] as const) {
      for (const scenario of ["local green", "missing", "selected green", "unreadable"] as const) {
        const label = `${gate} / ${scenario}`;
        const github = scenario === "local green" || scenario === "missing" ? "none" : "required";
        const config: Config = { ...defaults, github, checks: [{ name: "parser", run: ["node", "test.js"] }] };
        const target: Work.Target = { root, repo, issue, config };
        const run: LocalRun = scenario === "missing"
          ? { asked: sha, at: null, results: [], why: "Could not create the detached checkout" }
          : { asked: sha, at: sha, results: [{ name: "parser", state: "green" }] };
        vi.mocked(checkHead).mockReset().mockReturnValue(Effect.succeed(run));

        const hosted = vi.fn(() => Effect.succeed([
          { id: 1, name: "hosted", status: "completed", conclusion: "success", app: "github-actions" },
        ]));
        const selected = vi.fn(() => scenario === "unreadable"
          ? Effect.fail(new ForgeError({ operation: "githubChecks", why: "GitHub unavailable" }))
          : Effect.succeed({ complete: true, contexts: [
              { kind: "check" as const, name: "required", required: true, state: "green" as const },
              { kind: "status" as const, name: "optional", required: false, state: "red" as const },
            ] }));
        const merges: Array<{ pr: number; sha: string }> = [];
        const unused = () => Effect.die("Unexpected forge operation");
        const forge = Forge.of({
          canonical: unused, defaultBranch: unused, openPr: unused, prFor: unused,
          issues: unused, login: unused, reviews: unused,
          issue: () => Effect.succeed({ title: "Parser", body: "Preserve every line", url: "https://github.com/acme/parser/issues/78", open: true }),
          pr: () => Effect.succeed({ head: sha, branch: "parser", state: "open" as const, merged: null, url: "https://github.com/acme/parser/pull/7" }),
          comment: () => Effect.succeed({ url: "https://github.com/acme/parser/issues/78#issuecomment-1" }),
          setLabel: () => Effect.void,
          closeIssue: () => Effect.void,
          checkRuns: hosted,
          githubChecks: selected,
          merge: (_repo, ready) => Effect.sync(() => {
            merges.push({ pr: ready.pr, sha: ready.sha });
            return merged;
          }),
        });
        const layer = testLayer.pipe(Layer.provide(MemoryLedger.layer()));
        const result = await Effect.runPromise(Effect.gen(function* () {
          const store = yield* Store;
          const rules = rulesOf(config);
          let kept = yield* store.read(repo, issue, rules);
          for (const event of history(gate)) kept = yield* store.append(repo, issue, kept, event, rules);
          expect(kept.lane._tag, label).toBe(gate);
          const answer = yield* Work.next(target);
          const after = yield* store.read(repo, issue, rules);
          return { answer, events: after.events.slice(kept.events.length), lane: after.lane };
        }).pipe(
          Effect.provideService(Forge, forge),
          Effect.provideService(Lean, { run: () => Effect.die("Unexpected agent run") }),
          Effect.provide(layer),
        ));

        expect(checkHead, label).toHaveBeenCalledTimes(1);
        expect(checkHead, label).toHaveBeenCalledWith(root, repo, pr, sha, expect.objectContaining({ github }));
        expect(hosted, label).not.toHaveBeenCalled();
        if (github === "none") expect(selected, label).not.toHaveBeenCalled();
        else expect(selected, label).toHaveBeenCalledWith(repo, pr, sha);

        if (scenario === "missing") {
          expect(result.answer, label).toMatchObject({ mover: "wait", step: gate });
          expect(result.lane._tag, label).toBe(gate);
          expect(result.events, label).toHaveLength(0);
          expect(merges, label).toEqual([]);
        } else if (scenario === "unreadable") {
          expect(result.events, label).toMatchObject([{ _tag: "Stuck" }]);
          expect(result.answer, label).toMatchObject({ mover: "person", step: "Parked" });
          expect(merges, label).toEqual([]);
        } else {
          expect(merges, label).toEqual([{ pr, sha }]);
          expect(result.events, label).toMatchObject([{ _tag: gate === "Ship" ? "Merged" : "ExamMerged", sha: merged }]);
        }
      }
    }
  } finally {
    vi.mocked(checkHead).mockReset();
    rmSync(root, { recursive: true, force: true });
  }
});
