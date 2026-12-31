import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { describe, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean, type LeanAsk } from "./lean.ts";
import type { ReviewPack } from "./review.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { move, rate, review, reviewExam, type Target } from "./work.ts";

// Issue #65: the two review steps, called directly. The runner, the forge and the store are fakes. Git, the worktree and
// the checks are replaced below, and the project folder does not exist, so a real git call would fail the step.

vi.mock("./local.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./local.ts")>()),
  workspace: () => "/cirak-no-such-project/copy",
}));
vi.mock("./check.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./check.ts")>()),
  checkAt: async () => ({ _tag: "Green", ran: ["ok"] }),
}));
vi.mock("./review.ts", async (importOriginal) => {
  const { rubricFor } = await import("./rubric.ts");
  return {
    ...(await importOriginal<typeof import("./review.ts")>()),
    packReview: (_root: string, given: Omit<ReviewPack, "files" | "diff" | "rules" | "rubrics">): ReviewPack => ({
      ...given,
      files: [{ path: "src/rules.ts", added: 1, removed: 1, kind: "code" }],
      diff: "-export const rule = 1;\n+export const rule = 2;\n",
      rules: [],
      rubrics: [rubricFor("code", () => null)],
    }),
  };
});

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 65;
const PR = 20;
const OLD = "9".repeat(40);
const HEAD = "a".repeat(40);
const ticket = { title: "Add a rule", body: "The rule is missing." };

const config: Config = { ...defaults, checks: [{ name: "ok", run: ["true"] }] };
const target: Target = { repo, issue: ISSUE, root: "/cirak-no-such-project", config };

/** Runs `work` with a runner that always answers `form`. Answers its value, the prompts sent and the comments posted. */
const harness = async <A>(form: unknown, work: Effect.Effect<A, unknown, Store | Forge | Lean>) => {
  const prompts: Array<string> = [];
  const comments: Array<{ readonly number: number; readonly text: string }> = [];
  const no = () => Effect.die("not used in this test");
  const forge = Forge.of({
    canonical: no,
    defaultBranch: no,
    openPr: no,
    prFor: no,
    issue: no,
    issues: no,
    closeIssue: no,
    login: no,
    reviews: no,
    checkRuns: no,
    merge: no,
    setLabel: () => Effect.void,
    pr: () => Effect.succeed({ number: PR, state: "open", head: HEAD }),
    comment: (_repo: Repo, number: number, text: string) =>
      Effect.sync(() => {
        comments.push({ number, text });
        return { url: `https://github.com/acme/web/issues/${number}#issuecomment-1` };
      }),
  } as unknown as Forge["Service"]);
  const lean = Lean.of({
    run: (ask: LeanAsk) =>
      Effect.sync(() => {
        prompts.push(ask.prompt);
        return { session: "s1", form, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 };
      }),
  });
  const value = await Effect.runPromise(
    work.pipe(
      Effect.provideService(Forge, forge),
      Effect.provideService(Lean, lean),
      Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
    ) as Effect.Effect<A, unknown, never>,
  );
  return { value, prompts, comments };
};

const readLane = Effect.gen(function* () {
  return yield* (yield* Store).read(repo, ISSUE, rulesOf(config));
});

const append = (events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    let kept: Kept = yield* readLane;
    for (const event of events) kept = yield* store.append(repo, ISSUE, kept, event, rulesOf(config));
    return kept;
  });

const place = { file: "src/rules.ts", first: 1, last: 1 };
const ADVICE = "the rule's wording could be shorter";
const FIRST_FAULT = "the rule says the opposite of the plan";
const SECOND_FAULT = "the rule stops a normal commit";

const finding = (more: object) => ({
  kind: "code",
  source: "criterion",
  ref: "c1",
  file: null,
  fault: ADVICE,
  at: place,
  proof: "read the line",
  wants: "a shorter sentence",
  seen: "read",
  blocking: false,
  breaks: null,
  ...more,
});
const passing = {
  rows: [{ id: "c1", grade: "pass", where: [place], says: "read the changed line", limit: null }],
  findings: [finding({})],
  skipped: [],
  gaps: [],
};
// The advice stands between the two blocking findings.
const failing = {
  rows: [{ id: "c1", grade: "fail", where: [], says: "read the changed line", limit: null }],
  findings: [
    finding({ fault: FIRST_FAULT, wants: "the rule the plan lists", blocking: true, breaks: "line" }),
    finding({}),
    finding({ source: "check", ref: "bug", fault: SECOND_FAULT, wants: "a normal commit passes", blocking: true, breaks: "run" }),
  ],
  skipped: [],
  gaps: [],
};

/** The rule-change review, called directly on a lane whose rule changes just landed on their PR. */
const examReviewed = Effect.gen(function* () {
  const kept = yield* append([
    { _tag: "Triaged", doneWhen: ["the rule is there"] },
    { _tag: "Planned", plan: "the plan", exam: [{ path: "src/rules.ts", change: "add a rule", why: "the owner asked" }] } as Event,
    { _tag: "PlanApproved" },
    { _tag: "ExamLanded", pr: PR, sha: HEAD, files: ["src/rules.ts"] },
  ]);
  if (kept.lane._tag !== "ExamReview") throw new Error(`the lane is at ${kept.lane._tag}, not ExamReview`);
  const event = yield* reviewExam(target, kept.lane, ticket, kept, Effect.void);
  return { kept, event };
});

/** As `examReviewed`, with the step's answer then kept on the lane. Answers the lane as the store reads it after. */
const examKept = Effect.gen(function* () {
  const { kept, event } = yield* examReviewed;
  yield* move(target, kept, event);
  return yield* readLane;
});

/** The prompt's own section on noise: from its heading to the next one. */
const noiseSection = (prompt: string): string => {
  const found = prompt.split(/^# /m).filter((section) => /noise/i.test(section.split("\n")[0] ?? ""));
  expect(found).toHaveLength(1);
  return found[0] ?? "";
};

describe("the review step, called directly", () => {
  it("p1: the runner's prompt lists the point the owner rated noise, and not the other one, in its noise section", async () => {
    const openFault = "the lease never expires";
    const noiseFault = "the test could assert the exact message";
    const openText = `[bug] src/rules.ts:1 — ${openFault} — shows: ran it — wants: an expired lease frees the lane`;
    const noiseText = `[tests-prove-it] src/rules.ts:1 — ${noiseFault} — shows: read it — wants: the whole message`;
    const raised = (id: string, name: string, fault: string, text: string) => ({
      id,
      kind: "code",
      from: { source: "check", name },
      file: "src/rules.ts",
      fault,
      text,
      role: "blocks",
    });
    const { prompts } = await harness(
      passing,
      Effect.gen(function* () {
        yield* append([
          { _tag: "Triaged", doneWhen: ["an expired lease frees the lane"] },
          { _tag: "Planned", plan: "the plan" },
          { _tag: "PlanApproved" },
          { _tag: "Built" },
          { _tag: "ChecksPassed", sha: OLD },
          {
            _tag: "ReviewFailed",
            sha: OLD,
            findings: [openText, noiseText],
            raised: [raised("code-00000001", "bug", openFault, openText), raised("code-00000002", "tests-prove-it", noiseFault, noiseText)],
          } as Event,
        ]);
        yield* rate(target, 2, "noise");
        const kept = yield* append([{ _tag: "Fixed" }, { _tag: "ChecksPassed", sha: HEAD }]);
        if (kept.lane._tag !== "Review") throw new Error(`the lane is at ${kept.lane._tag}, not Review`);
        yield* review(target, kept.lane, ticket, kept);
      }),
    );
    expect(prompts.length).toBeGreaterThan(0);
    const noise = noiseSection(prompts[0] ?? "");
    expect(noise).toContain(noiseText);
    expect(noise).not.toContain(openFault);
  });
});

describe("the rule-change review step, called directly", () => {
  it("p2: a passed review with one piece of advice, kept on the lane, is saved as ExamReviewed with that advice", async () => {
    const { value: kept } = await harness(passing, examKept);
    const last = kept.events.at(-1);
    if (last?._tag !== "ExamReviewed") throw new Error(`the last saved event is ${last?._tag}, not ExamReviewed`);
    expect(last.advice).toHaveLength(1);
    expect(last.advice?.[0]).toContain(ADVICE);
    expect(kept.lane._tag).toBe("AwaitExamOk");
  });

  it("p3: a passed review with one piece of advice, kept on the lane, posts that advice on the rule changes' PR", async () => {
    const { comments } = await harness(passing, examKept);
    const onPr = comments.filter((c) => c.number === PR);
    expect(onPr).toHaveLength(1);
    expect(onPr[0]?.text).toContain(ADVICE);
  });

  it("p4: a form with two blocking findings and one piece of advice answers ExamRedo with exactly those two findings, in order", async () => {
    const { value } = await harness(failing, examReviewed);
    const { event } = value;
    if (event._tag !== "ExamRedo") throw new Error(`the step answered ${event._tag}, not ExamRedo`);
    expect(event.findings).toHaveLength(2);
    expect(event.findings?.[0]).toContain(FIRST_FAULT);
    expect(event.findings?.[1]).toContain(SECOND_FAULT);
  });
});
