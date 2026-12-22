import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { briefOf } from "./briefs.ts";
import { type Config, defaults, rulesOf } from "./config.ts";
import { criteriaOf } from "./criteria.ts";
import { findingsOf, idOf } from "./findings.ts";
import { Forge, type Repo } from "./forge.ts";
import { type Event, fold, type Lane, type Rules } from "./lane.ts";
import { Lean, type LeanAsk, LeanError } from "./lean.ts";
import { type Brief, type Decision, decisionsOf, eventOfReview, type From, type ReviewPack, reviewPrompt } from "./review.ts";
import { rubricFor } from "./rubric.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { next, type Target } from "./work.ts";

// Issue #33: a review's findings get stable ids from code, and an open or closed state on the lane.

const made: Array<string> = [];
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.CIRAK_HOME;
  const home = mkdtempSync(join(tmpdir(), "cirak-home-"));
  made.push(home);
  process.env.CIRAK_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.CIRAK_HOME;
  else process.env.CIRAK_HOME = saved;
  made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const SHA3 = "3".repeat(40);
const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 33;

const QUESTION = "How long is a lease?";
const ANSWER = "One hour";
const decisions: ReadonlyArray<Decision> = [{ id: "q1", ask: QUESTION, answer: ANSWER }];
const criteria = criteriaOf(["an expired lease frees the lane", "a live lease is kept"]);
const brief: Brief = { criteria, decisions, rubrics: [rubricFor("code", () => null)], ruleFiles: ["AGENTS.md"] };

/** One finding as the reviewer's form holds it. */
const point = (fault: string, over: Record<string, unknown> = {}) => ({
  kind: "code",
  source: "check",
  ref: "bug",
  file: null,
  fault,
  at: { file: "src/lock.ts", first: 10, last: 12 },
  proof: "read the function",
  wants: "the right result",
  seen: "read",
  blocking: true,
  breaks: "run",
  ...over,
});
type Point = ReturnType<typeof point>;
const advice = (fault: string, ref = "tests-prove-it") => point(fault, { ref, blocking: false, breaks: null });
const dispute = (fault: string) => point(fault, { source: "decision", ref: "q1", breaks: null });
const notMet = (fault: string, id: string) => point(fault, { source: "criterion", ref: id, breaks: "line" });

type Reviewed = Extract<Event, { _tag: "ReviewFailed" | "ReviewPassed" }>;

/** The event code makes of a reviewer's form with these findings. */
const reviewed = (sha: string, points: ReadonlyArray<Point>): Reviewed => {
  const rows = criteria.map((c) => ({
    id: c.id,
    grade: points.some((p) => p.source === "criterion" && p.ref === c.id && p.blocking) ? "fail" : "pass",
    where: [{ file: "src/lock.ts", first: 1, last: 2 }],
    says: "read the lines",
    limit: null,
  }));
  const read = eventOfReview({ rows, findings: points, skipped: [], gaps: [] }, sha, brief);
  if ("refused" in read) throw new Error(read.refused);
  const event = read.event;
  if (event._tag !== "ReviewFailed" && event._tag !== "ReviewPassed") throw new Error(`no verdict: ${event._tag}`);
  return event;
};

/** The id a review recorded for the finding with this fault. */
const idIn = (event: Reviewed, fault: string): string => {
  const found = (event.raised ?? []).filter((r) => r.fault === fault);
  if (found.length !== 1) throw new Error(`"${fault}" is recorded ${found.length} times`);
  return found[0]!.id;
};

/** A lane up to its first review. */
const before: ReadonlyArray<Event> = [
  { _tag: "Asked", question: QUESTION },
  { _tag: "Answered", answer: ANSWER },
  { _tag: "Triaged", doneWhen: [criteria[0]!.text, criteria[1]!.text] },
  { _tag: "Planned", plan: "the plan" },
  { _tag: "PlanApproved" },
  { _tag: "Built" },
  { _tag: "ChecksPassed", sha: SHA1 },
];
const fixedAt = (sha: string): ReadonlyArray<Event> => [{ _tag: "Fixed" }, { _tag: "ChecksPassed", sha }];

const plain: Rules = { rounds: 5, askBeforeShip: false, testsFirst: false, mutation: false };

/** What the lane lists, as fault and state, in no promised order. */
const states = (events: ReadonlyArray<Event>) =>
  findingsOf(events)
    .map((f) => `${f.id} ${f.state}`)
    .sort();

const fixPrompt = (lane: Lane, events: ReadonlyArray<Event>): string => {
  if (lane._tag !== "Fix") throw new Error(`expected Fix, got ${lane._tag}`);
  const info = { title: "Free a lane", body: "body", url: "https://github.com/acme/web/issues/33", open: true };
  return briefOf(lane, repo, ISSUE, info, defaults, decisionsOf(events));
};

const append = (events: ReadonlyArray<Event>, rules: Rules) =>
  Effect.gen(function* () {
    const store = yield* Store;
    let kept: Kept = yield* store.read(repo, ISSUE, rules);
    for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e, rules);
    return yield* store.read(repo, ISSUE, rules);
  });
const memory = () => testLayer.pipe(Layer.provide(MemoryLedger.layer()));

const ID = /^(code|doc|skill)-[0-9a-f]{8}$/;

describe("a finding's id", () => {
  it("p1: is the same for other letter case, extra spaces and another field order, and is the kind, a dash and 8 hex", () => {
    const at = { file: "src/lock.ts", first: 3, last: 4 };
    const pairs: ReadonlyArray<readonly [From, From]> = [
      [{ source: "criterion", id: "c1" }, { id: "c1", source: "criterion" }],
      [{ source: "check", name: "bug" }, { name: "bug", source: "check" }],
      [{ source: "deviation", about: "no lock file" }, { about: "no lock file", source: "deviation" }],
      [{ source: "rule", file: "AGENTS.md", rule: "no sleeps" }, { rule: "no sleeps", file: "AGENTS.md", source: "rule" }],
      [{ source: "decision", id: "q1" }, { id: "q1", source: "decision" }],
    ];
    for (const kind of ["code", "doc", "skill"] as const) {
      for (const [from, turned] of pairs) {
        const one = idOf({ kind, from, at, fault: "The lease never expires" });
        const two = idOf({ kind, from: turned, at, fault: "  the LEASE  never\n expires " });
        expect(two, from.source).toBe(one);
        expect(one).toMatch(new RegExp(`^${kind}-[0-9a-f]{8}$`));
      }
    }
  });

  it("p2: is the same in two reviews that give other lines, other proof and another wanted fix", () => {
    const fault = "The lease never expires";
    const first = reviewed(SHA1, [point(fault)]);
    const second = reviewed(SHA2, [
      point(fault, { at: { file: "src/lock.ts", first: 30, last: 41 }, proof: "ran it for two hours", wants: "the lease ends after an hour", seen: "ran" }),
    ]);
    expect(idIn(first, fault)).toMatch(ID);
    expect(idIn(second, fault)).toBe(idIn(first, fault));
  });

  it("p3: changes when only the kind, the origin, the file or the fault changes, for each origin", () => {
    const at = { file: "src/lock.ts", first: 3, last: 4 };
    const fault = "The lease never expires";
    // Each origin, with others that differ from it in one field, or only in the source.
    const origins: ReadonlyArray<readonly [From, ReadonlyArray<From>]> = [
      [{ source: "criterion", id: "q1" }, [{ source: "criterion", id: "c2" }, { source: "decision", id: "q1" }]],
      [{ source: "check", name: "bug" }, [{ source: "check", name: "no-secret" }, { source: "deviation", about: "bug" }]],
      [{ source: "deviation", about: "bug" }, [{ source: "deviation", about: "no lock file" }, { source: "criterion", id: "bug" }]],
      [
        { source: "rule", file: "AGENTS.md", rule: "no sleeps" },
        [
          { source: "rule", file: "CLAUDE.md", rule: "no sleeps" },
          { source: "rule", file: "AGENTS.md", rule: "no network" },
        ],
      ],
      [{ source: "decision", id: "q1" }, [{ source: "decision", id: "q2" }, { source: "check", name: "q1" }]],
    ];
    for (const [from, others] of origins) {
      const base = idOf({ kind: "code", from, at, fault });
      const changed = [
        idOf({ kind: "doc", from, at, fault }),
        ...others.map((other) => idOf({ kind: "code", from: other, at, fault })),
        idOf({ kind: "code", from, at: { ...at, file: "src/other.ts" }, fault }),
        idOf({ kind: "code", from, at: null, fault }),
        idOf({ kind: "code", from, at, fault: "The lease expires too soon" }),
      ];
      for (const id of changed) expect(id, from.source).not.toBe(base);
      // The kind also opens the id, so look past it: the hash itself must move.
      expect(changed[0]!.split("-")[1], from.source).not.toBe(base.split("-")[1]);
      expect(new Set(changed).size, from.source).toBe(changed.length);
    }
  });
});

describe("the lane's findings, open or closed", () => {
  it("p4: a blocking finding, advice and a point against a decision are all listed open, by id, after the ledger", async () => {
    const review = reviewed(SHA1, [point("The lease never expires"), advice("No test for a zero lease"), dispute("An hour is too short")]);
    const kept = await Effect.runPromise(
      append([...before, review], plain).pipe(Effect.provide(memory())) as Effect.Effect<Kept, unknown, never>,
    );
    const at = { file: "src/lock.ts", first: 10, last: 12 };
    const expected = [
      idOf({ kind: "code", from: { source: "check", name: "bug" }, at, fault: "The lease never expires" }),
      idOf({ kind: "code", from: { source: "check", name: "tests-prove-it" }, at, fault: "No test for a zero lease" }),
      idOf({ kind: "code", from: { source: "decision", id: "q1" }, at, fault: "An hour is too short" }),
    ];
    expect(states(kept.events)).toEqual(expected.map((id) => `${id} open`).sort());
    const roles = Object.fromEntries(findingsOf(kept.events).map((f) => [f.fault, f.role]));
    expect(roles).toEqual({ "The lease never expires": "blocks", "No test for a zero lease": "advice", "An hour is too short": "dispute" });
  });

  it("p5: a finding the next review does not raise is closed under the same id, whether that review passes or fails", () => {
    const bug = "The lease never expires";
    const note = "No test for a zero lease";
    const first = reviewed(SHA1, [point(bug), advice(note)]);
    const so = [...before, first, ...fixedAt(SHA2)];

    const passing = reviewed(SHA2, []);
    expect(passing._tag).toBe("ReviewPassed");
    expect(states([...so, passing])).toEqual([`${idIn(first, bug)} closed`, `${idIn(first, note)} closed`].sort());

    const other = "The lane is freed twice";
    const failing = reviewed(SHA2, [point(other)]);
    expect(failing._tag).toBe("ReviewFailed");
    expect(states([...so, failing])).toEqual(
      [`${idIn(first, bug)} closed`, `${idIn(first, note)} closed`, `${idIn(failing, other)} open`].sort(),
    );
  });

  it("p6: a finding raised again at moved lines is listed once and open, next to the new one under its own id", () => {
    // The plan's job: four findings, one fix that moves the code down 20 lines, then the bug again and one new advice.
    const line = "An expired lease keeps the lane";
    const bug = "The lease is read before it is written";
    const noteA = "No test for a zero lease";
    const noteB = "The helper was renamed for no reason";
    const noteC = "The clock is read twice";
    const first = reviewed(SHA1, [notMet(line, "c1"), point(bug), advice(noteA), advice(noteB, "smallest-change")]);
    const second = reviewed(SHA2, [
      point(bug, { at: { file: "src/lock.ts", first: 30, last: 32 }, proof: "ran it: the old value came out" }),
      advice(noteC, "smallest-change"),
    ]);
    expect(states([...before, first, ...fixedAt(SHA2), second])).toEqual(
      [
        `${idIn(first, line)} closed`,
        `${idIn(first, bug)} open`,
        `${idIn(first, noteA)} closed`,
        `${idIn(first, noteB)} closed`,
        `${idIn(second, noteC)} open`,
      ].sort(),
    );
  });

  it("p7: a closed finding that a later review raises again is listed once, as open", () => {
    const back = "The lease never expires";
    const other = "The lane is freed twice";
    const first = reviewed(SHA1, [point(back)]);
    const second = reviewed(SHA2, [point(other)]);
    const third = reviewed(SHA3, [point(back, { at: { file: "src/lock.ts", first: 50, last: 50 } })]);
    const closed = [...before, first, ...fixedAt(SHA2), second];
    expect(states(closed)).toEqual([`${idIn(first, back)} closed`, `${idIn(second, other)} open`].sort());
    expect(states([...closed, ...fixedAt(SHA3), third])).toEqual([`${idIn(first, back)} open`, `${idIn(second, other)} closed`].sort());
  });

  it("p11: the owner's answer, either way, closes the point against their decision and leaves the others open", () => {
    const bug = "The lease never expires";
    const note = "No test for a zero lease";
    const asked = "An hour is too short";
    const review = reviewed(SHA1, [point(bug), advice(note), dispute(asked)]);
    const others = [`${idIn(review, bug)} open`, `${idIn(review, note)} open`];
    const answers: ReadonlyArray<Event> = [{ _tag: "DecisionKept" }, { _tag: "DecisionChanged", note: "Two hours" }];
    expect(states([...before, review])).toEqual([...others, `${idIn(review, asked)} open`].sort());
    for (const answer of answers)
      expect(states([...before, review, answer]), answer._tag).toEqual([...others, `${idIn(review, asked)} closed`].sort());
  });
});

describe("the fix prompt", () => {
  it("p8: names both blocking findings by id, next to their text, after the test writer's step", () => {
    const bug = "The lease never expires";
    const line = "A live lease is dropped";
    const review = reviewed(SHA1, [point(bug), advice("No test for a zero lease"), notMet(line, "c2")]);
    if (review._tag !== "ReviewFailed") throw new Error("expected a failed review");
    const rules = { ...plain, testsFirst: true };
    const events: ReadonlyArray<Event> = [...before, review];
    expect(fold(events, rules)._tag).toBe("TestFindings");
    const written: ReadonlyArray<Event> = [...events, { _tag: "TestsWritten", sha: SHA2, files: ["src/lock-lease.test.ts"], checked: [] }];
    const lines = fixPrompt(fold(written, rules), written).split("\n");
    expect(review.findings).toHaveLength(2);
    for (const fault of [bug, line]) {
      const text = review.findings.find((f) => f.includes(fault))!;
      expect(lines).toContain(`- ${idIn(review, fault)}: ${text}`);
    }
  });

  it("p9: names the blocking findings by id and the owner's new decision with none, when the owner sides with the review", () => {
    const bug = "The lease never expires";
    const line = "A live lease is dropped";
    const note = "A lease now lasts two hours";
    const review = reviewed(SHA1, [dispute("An hour is too short"), point(bug), notMet(line, "c2")]);
    if (review._tag !== "ReviewFailed") throw new Error("expected a failed review");
    expect(fold([...before, review], plain)._tag).toBe("AwaitDecision");
    const events: ReadonlyArray<Event> = [...before, review, { _tag: "DecisionChanged", note }];
    const lines = fixPrompt(fold(events, plain), events).split("\n");
    for (const fault of [bug, line]) {
      const text = review.findings.find((f) => f.includes(fault))!;
      expect(lines).toContain(`- ${idIn(review, fault)}: ${text}`);
    }
    const decided = lines.filter((l) => l.includes(note));
    expect(decided.length).toBeGreaterThan(0);
    for (const l of decided) {
      expect(l).not.toMatch(/(code|doc|skill)-[0-9a-f]{8}/);
      expect(l).not.toMatch(/\b(null|undefined)\b/);
    }
  });
});

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (cwd: string, message: string) => {
  sh(cwd, "add", "-A");
  sh(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", message);
};

/** An origin with main, and the project folder whose lane ref holds one commit on top of main. */
const world = () => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-finding-ids-"));
  made.push(dir);
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  mkdirSync(join(work, "src"));
  writeFileSync(join(work, "src", "lock.ts"), "export const lease = 1;\n");
  commit(work, "main");
  sh(work, "remote", "add", "origin", origin);
  sh(work, "push", "-q", "origin", "main");
  writeFileSync(join(work, "src", "lock.ts"), "export const lease = 2;\n");
  commit(work, "the lane");
  const head = sh(work, "rev-parse", "HEAD");
  sh(work, "update-ref", `refs/cirak/lane/${ISSUE}`, head);
  sh(work, "reset", "-q", "--hard", "HEAD~1");
  return { root: work, head };
};

const config = {
  rounds: 5,
  prefix: "",
  ship: { ask: false },
  tests: { run: null },
  mutation: { on: false },
  checks: [{ name: "ok", run: ["true"] }],
  install: [],
  within: 60,
  agents: { review: { model: "claude:test", backup: "claude:test", effort: null, budget: null } },
} as unknown as Config;

const no = () => Effect.die("not used in this test");
const forge = Forge.of({
  canonical: no,
  defaultBranch: no,
  openPr: no,
  prFor: no,
  issue: () => Effect.succeed({ number: ISSUE, title: "Free a lane", body: "body", open: true, labels: [] }),
  issues: no,
  comment: () => Effect.succeed({ url: "https://github.com/acme/web/issues/33#issuecomment-1" }),
  closeIssue: no,
  setLabel: () => Effect.void,
  pr: no,
  login: no,
  reviews: no,
  checkRuns: no,
  merge: no,
} as unknown as Forge["Service"]);

describe("the next review", () => {
  it("p10: the reviewer is sent the open finding with its id and exact fault, and not the closed one", async () => {
    const { root, head } = world();
    const t: Target = { repo, issue: ISSUE, root, config };
    const open = "The Lease in lock.ts never expires, so the lane stays Held";
    const closed = "The lane is freed twice when two holders let go";
    const first = reviewed(SHA1, [point(open), point(closed)]);
    const second = reviewed(SHA2, [point(open, { at: { file: "src/lock.ts", first: 30, last: 32 } })]);
    const prompts: Array<string> = [];
    const runner = Lean.of({
      run: (ask: LeanAsk) => {
        prompts.push(ask.prompt);
        return Effect.fail(new LeanError({ kind: "failed", why: "this fake runner gives no form", usd: null, usage: null }));
      },
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const kept = yield* append([...before, first, ...fixedAt(SHA2), second, ...fixedAt(head)], rulesOf(config));
        expect(kept.lane._tag).toBe("Review");
        yield* Effect.exit(next(t));
      }).pipe(
        Effect.provideService(Forge, forge),
        Effect.provideService(Lean, runner),
        Effect.provide(Layer.mergeAll(memory(), Logger.layer([Logger.make(() => {})]))),
      ) as Effect.Effect<void, unknown, never>,
    );
    expect(prompts.length).toBeGreaterThan(0);
    const prompt = prompts[0]!;
    expect(prompt).toContain(idIn(first, open));
    expect(prompt).toContain(open);
    expect(prompt).not.toContain(idIn(first, closed));
    expect(prompt).not.toContain(closed);
  });

  it("p12: the prompt leaves out points rated noise, from a cut line, or against a decision, and lists the ordinary one", () => {
    const ordinary = "The lease never expires";
    const noisy = "The test could assert the whole message";
    const cut = "A live lease is dropped";
    const against = "An hour is too short";
    const review = reviewed(SHA1, [advice(noisy), notMet(cut, "c2"), dispute(against), point(ordinary)]);
    const noise = review.advice ?? [];
    expect(noise).toHaveLength(1);
    const pack: ReviewPack = {
      issue: { number: ISSUE, title: "Free a lane", body: "body" },
      change: "PR #13",
      head: SHA2,
      // c2 was cut from the scope since.
      criteria: criteria.filter((c) => c.id === "c1"),
      plan: "the plan",
      deviations: [],
      decisions,
      checks: ["build"],
      files: [{ path: "src/lock.ts", added: 3, removed: 1, kind: "code" }],
      diff: "+const x = 1\n",
      rules: [],
      rubrics: brief.rubrics,
      noise,
      open: findingsOf([...before, review]),
    };
    const prompt = reviewPrompt(pack);
    expect(prompt).toContain(idIn(review, ordinary));
    expect(prompt).toContain(ordinary);
    for (const fault of [noisy, cut, against]) expect(prompt, fault).not.toContain(idIn(review, fault));
    for (const fault of [cut, against]) expect(prompt).not.toContain(fault);
  });
});
