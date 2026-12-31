import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { expect, it } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { criteriaOf } from "./criteria.ts";
import { isRuleOf } from "./exam.ts";
import { Forge, type Repo } from "./forge.ts";
import { eventOfPlan } from "./intake.ts";
import type { Event } from "./lane.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { say, type Target } from "./work.ts";

const repo: Repo = { owner: "acme", name: "scanner" };
const issue = 96;
const A = "a".repeat(40);
const WHY = "one regex in one file";
// A test command is set, and mutation is on.
const config: Config = { ...defaults, tests: { ...defaults.tests, run: ["vitest"] }, mutation: { ...defaults.mutation, on: true } };
const target: Target = { repo, issue, root: "/nowhere", config };

const doneWhen = ["E160B stays a letter", "plain words stay words"] as const;
const criteria = criteriaOf([...doneWhen]);
const property = (n: number) => ({ when: `code ${n} is read`, result: "it parses as a code", why: "else it reads as a word", behavior: "new", code: [] });
const properties = (count: number) => Array.from({ length: count }, (_, i) => property(i + 1));
const form = {
  plan: "- change the regex",
  files: [{ path: "src/models.ts", new: false }, { path: "src/words.ts", new: false }],
  covers: [{ criterion: "c1", by: "the regex" }, { criterion: "c2", by: "the word list" }],
  properties: properties(2),
  noTestsWhy: null,
  api: null,
  exam: [],
  doneWhen: criteria.map((c) => ({ id: c.id, text: c.text })),
  tasks: [{ title: "All of it", criteria: ["c1", "c2"], files: ["src/models.ts", "src/words.ts"] }],
};
const plan = (over: object, small: boolean) =>
  eventOfPlan({ ...form, ...over, size: { small, why: WHY } }, criteria, false, {
    exists: (path) => path === "src/models.ts" || path === "src/words.ts",
    isRule: isRuleOf([]),
  });
const plannedAs = (small: boolean): Extract<Event, { _tag: "Planned" }> => {
  const answer = plan({}, small);
  if (!("event" in answer) || answer.event._tag !== "Planned") throw new Error("the plan was refused");
  return answer.event;
};

const run = <X>(effect: Effect.Effect<X, unknown, Store | Forge>) => {
  const no = () => Effect.die("not used in this test");
  const forge = {
    canonical: no, defaultBranch: no, openPr: no, prFor: no, issue: no, issues: no, pr: no, login: no, reviews: no, checkRuns: no, merge: no, closeIssue: no,
    comment: () => Effect.succeed({ url: "https://github.com/acme/scanner/issues/96#issuecomment-1" }),
    setLabel: () => Effect.void,
  } as unknown as Forge["Service"];
  return Effect.runPromise(
    effect.pipe(
      Effect.provideService(Forge, forge),
      Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
    ) as Effect.Effect<X, unknown, never>,
  );
};
const keep = (event: Event) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const kept: Kept = yield* store.read(repo, issue, rulesOf(config));
    yield* store.append(repo, issue, kept, event, rulesOf(config));
    // Read back from the ledger, as every later command does.
    return (yield* store.read(repo, issue, rulesOf(config))).lane;
  });
const triaged: Event = { _tag: "Triaged", doneWhen };

it("p7: a small plan with a rule change, two tasks or six properties is refused, and the message says which limit", () => {
  const over = {
    rule: { exam: [{ path: "AGENTS.md", change: "say how codes are read", why: "the reader needs it" }] },
    tasks: { properties: properties(2).map((p, i) => ({ ...p, task: i + 1 })), tasks: [{ title: "Codes", criteria: ["c1"], files: ["src/models.ts"] }, { title: "Words", criteria: ["c2"], files: ["src/words.ts"] }] },
    properties: { properties: properties(6) },
  };
  const refusals = Object.values(over).map((o) => {
    // Nothing else is wrong with the plan: the same one passes when it does not say small.
    expect(plan(o, false)).toHaveProperty("event");
    const answer = plan(o, true);
    return "refused" in answer ? answer.refused : "";
  });
  expect(refusals[0]).toMatch(/rule/i);
  expect(refusals[1]).toMatch(/task/i);
  expect(refusals[2]).toMatch(/propert/i);
  expect(new Set(refusals).size).toBe(3);

  // At the limit it is still small.
  expect(plan({ properties: properties(5) }, true)).toHaveProperty("event");
});

it("p8: the plan shows small and why, and the owner's yes with size full sends it to the test writer first", async () => {
  const planned = plannedAs(true);
  expect(planned.plan).toMatch(/\bsmall\b/i);
  expect(planned.plan).toContain(WHY);

  const approvedWith = (words: "approve" | { readonly approve: "small" | "full" }) =>
    run(
      Effect.gen(function* () {
        yield* keep(triaged);
        yield* keep(planned);
        yield* say(target, words);
        return (yield* (yield* Store).read(repo, issue, rulesOf(config))).lane._tag;
      }),
    );
  expect(await approvedWith({ approve: "full" })).toBe("Tests");
  // The owner's word is what changed it.
  expect(await approvedWith("approve")).toBe("Build");
});

it("p9: a small lane goes yes, build, checks, review, fix, with no test-writer or mutation step", async () => {
  expect(rulesOf(config)).toMatchObject({ testsFirst: true, mutation: true });
  const planned = plannedAs(true);
  expect(planned.properties).toHaveLength(2);
  await run(
    Effect.gen(function* () {
      yield* keep(triaged);
      yield* keep(planned);
      expect((yield* keep({ _tag: "PlanApproved" }))._tag).toBe("Build");
      expect((yield* keep({ _tag: "Built" }))._tag).toBe("Check");
      expect((yield* keep({ _tag: "ChecksPassed", sha: A }))._tag).toBe("Review");
      expect((yield* keep({ _tag: "ReviewFailed", sha: A, findings: ["a lower-case code is lost"], breaks: [true] }))._tag).toBe("Fix");
    }),
  );
});
