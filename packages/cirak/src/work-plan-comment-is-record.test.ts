import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type Config, rulesOf } from "./config.ts";
import { criteriaOf } from "./criteria.ts";
import { isRuleOf } from "./exam.ts";
import { Forge, type Repo } from "./forge.ts";
import { eventOfPlan } from "./intake.ts";
import type { Event } from "./lane.ts";
import { Lean } from "./lean.ts";
import { Store, testLayer } from "./store.ts";
import { move, type Target } from "./work.ts";

// The plan comment on the issue is a record for every reader (issue #189). The plan's event is made from a planner's
// form, as in a real run, and goes through the real `move` to a fake GitHub that keeps each comment.

const repo: Repo = { owner: "acme", name: "jobs" };
const ISSUE = 58;
const ADA = "ada";

let home = "";
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "cirak-plan-record-"));
  vi.stubEnv("CIRAK_HOME", join(home, "cirak"));
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const DONE_WHEN = "jobs wait in a queue";
const criteria = criteriaOf([DONE_WHEN]);
const CODE = "src/queue.ts";
const SETTINGS = ".kalfa/kalfa.toml";
const RECORD = ".kalfa/decisions/0000-use-a-queue.md";
const ASK = "How many jobs may run at once?";
const LEAN = "One at a time";
const CHANGE = "Turn the strict mode on";
const GAP = "The ticket does not name a limit.";

type Parts = { readonly question?: boolean; readonly rule?: boolean; readonly record?: boolean };

/** The event of a planner's form with these parts. No word of the form itself is `you` or `your`. */
const plannedWith = ({ question = false, rule = false, record = false }: Parts): Event => {
  const files = [{ path: CODE, new: false }, ...(record ? [{ path: RECORD, new: true }] : [])];
  const form = {
    size: { small: false, why: "it changes how jobs run" },
    plan: "- put each job in a queue",
    files,
    covers: [{ criterion: "c1", by: "the queue" }],
    properties: [{ when: "two jobs come in", result: "the second one waits", why: "else they clash", behavior: "new", code: [], tool: "test", task: null }],
    noTestsWhy: null,
    api: null,
    exam: rule ? [{ path: SETTINGS, change: CHANGE, why: "the queue needs it" }] : [],
    doneWhen: criteria.map((c) => ({ id: c.id, text: c.text })),
    tasks: [{ title: "All of it", criteria: ["c1"], files: files.map((f) => f.path) }],
    questions: question
      ? [{ ask: ASK, options: [LEAN, "Two at a time"], lean: LEAN, why: "jobs clash", cost: "It is slower", sure: 80, doubt: "The load is not known" }]
      : [],
    gaps: [GAP],
    pointers: [],
    jobs: [],
  };
  const onMain = [CODE, SETTINGS];
  const answer = eventOfPlan(form, criteria, false, { exists: (path) => onMain.includes(path), isRule: isRuleOf([]) });
  if ("refused" in answer) throw new Error(`the plan was refused: ${answer.refused}`);
  return answer.event;
};

/** The comments GitHub keeps when a triaged lane gets this plan. */
const commentsOf = async (planned: Event): Promise<ReadonlyArray<{ readonly n: number; readonly body: string }>> => {
  const posted: Array<{ readonly n: number; readonly body: string }> = [];
  const forge = {
    login: () => Effect.succeed(ADA),
    assignees: () => Effect.succeed([ADA]),
    comment: (_: Repo, n: number, body: string) =>
      Effect.sync(() => {
        posted.push({ n, body });
        return { url: `https://github.com/acme/jobs/issues/${n}#issuecomment-${posted.length}` };
      }),
    setLabel: () => Effect.void,
  } as unknown as Forge["Service"];
  const lean = { run: () => Effect.die("no model runs in this test") } as unknown as Lean["Service"];
  const config = { rounds: 3, ship: { ask: false }, tests: { run: null }, mutation: { on: false }, checks: [] } as unknown as Config;
  const target: Target = { repo, issue: ISSUE, root: join(home, "project"), config };
  const rules = rulesOf(config);
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      const empty = yield* store.read(repo, ISSUE, rules);
      const triaged = yield* store.append(repo, ISSUE, empty, { _tag: "Triaged", doneWhen: [DONE_WHEN] }, rules);
      yield* move(target, triaged, planned);
    }).pipe(Effect.provideService(Forge, forge), Effect.provideService(Lean, lean), Effect.provide(layer)) as Effect.Effect<void, unknown, never>,
  );
  return posted;
};

it("p1: the plan comment on the issue never says `you` or `your`, with open questions, rule changes or a new record", async () => {
  const plans: ReadonlyArray<{ readonly name: string; readonly parts: Parts; readonly holds: ReadonlyArray<string> }> = [
    { name: "none of them", parts: {}, holds: [] },
    { name: "an open question", parts: { question: true }, holds: [ASK, LEAN] },
    { name: "a rule change", parts: { rule: true }, holds: [SETTINGS, CHANGE] },
    { name: "a new record", parts: { record: true }, holds: [RECORD] },
    { name: "all of them", parts: { question: true, rule: true, record: true }, holds: [ASK, LEAN, SETTINGS, CHANGE, RECORD] },
  ];
  const speaking: Array<string> = [];
  for (const { name, parts, holds } of plans) {
    const posted = await commentsOf(plannedWith(parts));
    expect(posted.map((p) => p.n), name).toEqual([ISSUE]);
    const { body } = posted[0]!;
    // The parts stay in the record. The files are also in a hidden list, which no reader sees.
    const shown = body.replace(/<!--[\s\S]*?-->/g, "");
    for (const part of [DONE_WHEN, GAP, ...holds]) expect(shown, name).toContain(part);
    for (const line of body.split("\n")) if (/\byou(r|rs|rself)?\b/i.test(line)) speaking.push(`${name}: ${line}`);
  }
  expect(speaking).toEqual([]);
});
