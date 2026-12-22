import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { examForm } from "./exam.ts";
import { Forge, ForgeError, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean, type LeanAsk, LeanError } from "./lean.ts";
import { reviewForm } from "./review.ts";
import { Store, testLayer } from "./store.ts";
import { next, say, type Target } from "./work.ts";

// Issue #77: while the rule changes' PR waits on the owner, they can drop a listed change or go back to planning.
// Everything runs through `say` and `next`: a real git origin, a fake GitHub, and a fake writer and reviewer.

/** These tests start many git processes. */
const SLOW = 60_000;

const made: Array<string> = [];
let saved: string | undefined;
const temp = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), name));
  made.push(dir);
  return dir;
};
beforeEach(() => {
  saved = process.env.CIRAK_HOME;
  process.env.CIRAK_HOME = temp("cirak-home-");
});
afterEach(() => {
  if (saved === undefined) delete process.env.CIRAK_HOME;
  else process.env.CIRAK_HOME = saved;
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 50;
const SHA = "a".repeat(40);

const SETTINGS = ".cirak.toml";
const CI = ".cirak/workflows/ci.md";
const AGENTS = "AGENTS.md";
const settings = { path: SETTINGS, change: "set the test command", why: "tests first needs it" };
const ci = { path: CI, change: "describe the nightly parser run", why: "the parser breaks at night" };
const agents = { path: AGENTS, change: "ask for short sentences", why: "the owner reads every word" };
const NOTE = "we keep hosted runs out of this ticket";

const config: Config = {
  ...defaults,
  rounds: 3,
  prefix: "",
  github: "none",
  ship: { ...defaults.ship, ask: false },
  tests: { ...defaults.tests, run: null },
  mutation: { ...defaults.mutation, on: false },
  checks: [{ name: "ok", run: ["true"] }],
  install: [],
};
const rules = rulesOf(config);

const approved: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["the parser keeps every line", "an empty file is fine"] },
  { _tag: "Planned", plan: "Build the parser, then wire it in.", exam: [settings, ci] },
  { _tag: "PlanApproved" },
];
/** The rule changes' PR #9 waits on the owner. */
const waiting: ReadonlyArray<Event> = [
  ...approved,
  { _tag: "ExamLanded", pr: 9, sha: SHA, files: [SETTINGS, CI] },
  { _tag: "ExamReviewed", sha: SHA },
];

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** An origin with a main branch, and the project's own folder. */
const project = () => {
  const dir = temp("cirak-exam-drop-");
  const origin = join(dir, "origin.git");
  const root = join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  git(root, "config", "user.email", "t@t");
  git(root, "config", "user.name", "t");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "parser.ts"), "export const parse = 1;\n");
  writeFileSync(join(root, SETTINGS), "# settings\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "main");
  git(root, "remote", "add", "origin", origin);
  git(root, "push", "-q", "origin", "main");
  return { origin, root };
};

type Pull = { state: "open" | "closed"; body: string; readonly branch: string };
type Review = { readonly paths: ReadonlyArray<string>; readonly pass: boolean };

/** GitHub, the writer and the reviewer, all fake; `origin` null when no test step reads git. */
const world = (origin: string | null, pulls: ReadonlyArray<readonly [number, Pull]> = []) => {
  const prs = new Map<number, Pull>(pulls);
  const comments: Array<{ readonly n: number; readonly body: string }> = [];
  const writerAsks: Array<LeanAsk> = [];
  /** What the writer hands back, one list of files per ask. */
  const writes: Array<ReadonlyArray<{ readonly path: string; readonly text: string }>> = [];
  /** What each review grades: one row per path, in the list's order. */
  const reviews: Array<Review> = [];
  const knobs = { closeFails: false, closeAsked: 0 };
  const unused = () => Effect.die("not used in this test");
  const headOf = (pull: Pull) => (origin === null ? SHA : git(origin, "rev-parse", `refs/heads/${pull.branch}`));

  const forge = Forge.of({
    canonical: unused,
    issues: unused,
    login: unused,
    reviews: unused,
    checkRuns: unused,
    merge: unused,
    closeIssue: unused,
    defaultBranch: () => Effect.succeed("main"),
    issue: () => Effect.succeed({ title: "Parser", body: "Keep every line", url: "https://github.com/acme/web/issues/50", open: true }),
    comment: (_repo, n, body) =>
      Effect.sync(() => {
        comments.push({ n, body });
        return { url: `https://github.com/acme/web/issues/${n}#issuecomment-1` };
      }),
    setLabel: () => Effect.void,
    openPr: (_repo, pr) =>
      Effect.sync(() => {
        const n = 9 + prs.size;
        prs.set(n, { state: "open", body: pr.body, branch: pr.head });
        return n;
      }),
    prFor: (_repo, head) => Effect.sync(() => [...prs].find(([, p]) => p.branch === head && p.state === "open")?.[0] ?? null),
    pr: (_repo, n) =>
      Effect.sync(() => {
        const pull = prs.get(n)!;
        return { url: `https://github.com/acme/web/pull/${n}`, head: headOf(pull), branch: pull.branch, state: pull.state, merged: null };
      }),
    closePr: (_repo, n) =>
      Effect.suspend(() => {
        knobs.closeAsked++;
        if (knobs.closeFails) return Effect.fail(new ForgeError({ operation: "closePr", why: "GitHub is down" }));
        prs.get(n)!.state = "closed";
        return Effect.void;
      }),
    editPr: (_repo, n, body) =>
      Effect.sync(() => {
        prs.get(n)!.body = body;
      }),
  });

  const place = (file: string) => ({ file, first: 1, last: 1 });
  const sheet = ({ paths, pass }: Review) => ({
    rows: paths.map((path, i) => ({ id: `c${i + 1}`, grade: pass ? "pass" : "fail", where: [place(path)], says: "read the file", limit: null })),
    findings: pass
      ? []
      : paths.map((path, i) => ({
          kind: "code",
          source: "criterion",
          ref: `c${i + 1}`,
          file: null,
          fault: `the text is unclear in part ${i + 1}`,
          at: place(path),
          proof: "read the line",
          wants: "a clear sentence",
          seen: "read",
          blocking: true,
          breaks: "line",
        })),
    skipped: [],
    gaps: [],
  });
  const lean = Lean.of({
    run: (ask) =>
      Effect.suspend(() => {
        let form: unknown;
        if (ask.form === examForm) {
          writerAsks.push(ask);
          const files = writes.shift();
          form = files && { files };
        } else if (ask.form === reviewForm) {
          const review = reviews.shift();
          form = review && sheet(review);
        }
        return form === undefined
          ? Effect.fail(new LeanError({ kind: "failed", why: "this fake has no more answers", usd: null, usage: null }))
          : Effect.succeed({ session: "s1", form, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 });
      }),
  });

  const run = <A>(body: Effect.Effect<A, unknown, Store | Forge | Lean>): Promise<A> => {
    const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
    return Effect.runPromise(
      body.pipe(Effect.provideService(Forge, forge), Effect.provideService(Lean, lean), Effect.provide(layer)) as Effect.Effect<A, unknown, never>,
    );
  };
  return { prs, comments, writerAsks, writes, reviews, knobs, headOf, run };
};

const read = Effect.gen(function* () {
  return yield* (yield* Store).read(repo, ISSUE, rules);
});
const keep = (events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    let kept = yield* store.read(repo, ISSUE, rules);
    for (const event of events) kept = yield* store.append(repo, ISSUE, kept, event, rules);
    return kept;
  });

/** PR #9 waits on the owner, with no git behind it: for what `say` and the choices do. */
const atOwner = () => {
  const w = world(null, [[9, { state: "open", body: "the rule changes", branch: "cirak-50-rules" }]]);
  const t: Target = { repo, issue: ISSUE, root: temp("cirak-root-"), config };
  return { w, t };
};

const changedOn = (origin: string, head: string) => git(origin, "diff", "--name-only", `main...${head}`).split("\n").filter(Boolean);

/** The #50 case, run for real: written, sent back by its review, written again, passed, then one change dropped and the lane run on. */
const dropAfterRedo = async () => {
  const { origin, root } = project();
  const w = world(origin);
  const t: Target = { repo, issue: ISSUE, root, config };
  w.writes.push(
    [{ path: SETTINGS, text: "# one\n" }, { path: CI, text: "# nightly, one\n" }],
    [{ path: SETTINGS, text: "# two\n" }, { path: CI, text: "# nightly, two\n" }],
    [{ path: SETTINGS, text: "# three\n" }],
  );
  w.reviews.push({ paths: [SETTINGS, CI], pass: false }, { paths: [SETTINGS, CI], pass: true }, { paths: [SETTINGS], pass: true });
  const seen = await w.run(
    Effect.gen(function* () {
      yield* keep(approved);
      yield* next(t);
      const before = yield* read;
      expect(before.lane).toMatchObject({ _tag: "AwaitExamOk", pr: 9 });
      expect(before.events.filter((e) => e._tag === "ExamRedo")).toHaveLength(1);
      const bodyBefore = w.prs.get(9)!.body;
      const asksBefore = w.writerAsks.length;
      const filesBefore = changedOn(origin, w.headOf(w.prs.get(9)!));
      yield* say(t, { cut: NOTE, drop: [CI] });
      yield* next(t);
      return { after: yield* read, bodyBefore, asksBefore, filesBefore };
    }),
  );
  return { ...seen, w, origin };
};

describe("the owner's answers to the rule changes", () => {
  it("p5: a drop of an unlisted path, of no path, or with an empty note is refused with the reason, and keeps no event", async () => {
    const { w, t } = atOwner();
    const typo = ".cirak/workflow/ci.md";
    await w.run(
      Effect.gen(function* () {
        const before = yield* keep(waiting);
        const cases = [
          { words: { cut: NOTE, drop: [typo] }, names: [typo, SETTINGS, CI] },
          { words: { cut: NOTE, drop: [CI, typo] }, names: [typo, SETTINGS, CI] },
          { words: { cut: NOTE, drop: [] }, names: [SETTINGS, CI] },
          { words: { cut: "", drop: [CI] }, names: ["note"] },
          { words: { cut: "  ", drop: [CI] }, names: ["note"] },
        ];
        for (const { words, names } of cases) {
          const label = JSON.stringify(words);
          const said = yield* say(t, words).pipe(Effect.result);
          expect(said._tag, label).toBe("Failure");
          if (said._tag !== "Failure") continue;
          for (const name of names) expect(said.failure.why, label).toContain(name);
          const after = yield* read;
          expect(after.events, label).toEqual(before.events);
          expect(after.lane._tag, label).toBe("AwaitExamOk");
        }
      }),
    );
  });

  it("p6: one drop keeps one event with the note and the path, and the issue gets a comment that names both", async () => {
    const { w, t } = atOwner();
    const { before, history } = await w.run(
      Effect.gen(function* () {
        const before = yield* keep(waiting);
        yield* say(t, { cut: NOTE, drop: [CI] });
        return { before: before.events, history: yield* (yield* Store).history(repo, ISSUE) };
      }),
    );
    expect(history).toHaveLength(before.length + 1);
    expect(history.at(-1)).toMatchObject({ _tag: "ExamCut", note: NOTE, drop: [CI] });
    const naming = w.comments.filter((c) => c.n === ISSUE && c.body.includes(NOTE) && c.body.includes(CI));
    expect(naming).toHaveLength(1);
  });

  it("p7: after a drop the writer is not asked for the dropped file, its answer without it is taken, and the PR's new head does not change it", async () => {
    const { w, origin, after, asksBefore, filesBefore } = await dropAfterRedo();
    // Before the drop, the writer was asked for both files, and both were on the PR.
    expect(w.writerAsks[0]!.prompt).toContain(ci.change);
    expect([...filesBefore].sort()).toEqual([SETTINGS, CI].sort());

    const asks = w.writerAsks.slice(asksBefore);
    // One ask: the answer was not refused.
    expect(asks).toHaveLength(1);
    expect(asks[0]!.prompt).toContain(settings.change);
    expect(asks[0]!.prompt).not.toContain(ci.change);
    // The review's sheet had one row, so this also says the review had one criterion.
    expect(after.lane).toMatchObject({ _tag: "AwaitExamOk", pr: 9 });
    const pull = w.prs.get(9)!;
    expect(pull.state).toBe("open");
    const head = w.headOf(pull);
    expect(changedOn(origin, head)).toEqual([SETTINGS]);
    expect(git(origin, "show", `${head}:${SETTINGS}`)).toBe("# three");
  }, SLOW);

  it("p8: once the new version is on the open PR after a drop, the PR's text lists the changes left and not the dropped one", async () => {
    const { w, bodyBefore } = await dropAfterRedo();
    expect(bodyBefore).toContain(CI);
    const body = w.prs.get(9)!.body;
    expect(body).toContain(SETTINGS);
    expect(body).toContain(settings.change);
    expect(body).not.toContain(CI);
    expect(body).not.toContain(ci.change);
  }, SLOW);

  it("p10: going back to planning puts the lane at planning with the note and the same done-when lines, and the event in its history", async () => {
    const { w, t } = atOwner();
    const { before, after } = await w.run(
      Effect.gen(function* () {
        const before = yield* keep(waiting);
        yield* say(t, { changes: NOTE, replan: true });
        return { before, after: yield* read };
      }),
    );
    if (before.lane._tag !== "AwaitExamOk") throw new Error("the lane does not wait on the owner");
    expect(after.lane).toMatchObject({ _tag: "Plan", note: NOTE });
    if (after.lane._tag !== "Plan") throw new Error("the lane is not at planning");
    expect(after.lane.criteria).toEqual(before.lane.brief.criteria);
    expect(after.events).toHaveLength(before.events.length + 1);
    expect(after.events.at(-1)).toMatchObject({ _tag: "PlanChangesAsked", note: NOTE });
  });

  it("p11: dropping every change, or going back to planning, closes the PR, and a failed close does not undo the answer", async () => {
    const answers = [
      { words: { cut: NOTE, drop: [SETTINGS, CI] }, lane: "Build", event: "ExamCut" },
      { words: { changes: NOTE, replan: true as const }, lane: "Plan", event: "PlanChangesAsked" },
    ];
    for (const { words, lane, event } of answers) {
      for (const closeFails of [false, true]) {
        const label = `${event}, ${closeFails ? "GitHub refuses" : "GitHub closes it"}`;
        const { w, t } = atOwner();
        w.knobs.closeFails = closeFails;
        const { said, after } = await w.run(
          Effect.gen(function* () {
            yield* keep(waiting);
            const said = yield* say(t, words);
            return { said, after: yield* read };
          }),
        );
        expect(said._tag, label).toBe(lane);
        expect(after.lane._tag, label).toBe(lane);
        expect(after.events.at(-1)?._tag, label).toBe(event);
        expect(w.knobs.closeAsked, label).toBeGreaterThan(0);
        expect(w.prs.get(9)!.state, label).toBe(closeFails ? "open" : "closed");
      }
    }
  });

  it("p12: a new plan's rule changes go out as a PR of only the new files, with the old rule branch still on origin", async () => {
    const { origin, root } = project();
    const w = world(origin);
    const t: Target = { repo, issue: ISSUE, root, config };
    w.writes.push(
      [{ path: SETTINGS, text: "# one\n" }, { path: CI, text: "# nightly, one\n" }],
      [{ path: AGENTS, text: "# Write short sentences\n" }],
    );
    w.reviews.push({ paths: [SETTINGS, CI], pass: true }, { paths: [AGENTS], pass: true });
    const after = await w.run(
      Effect.gen(function* () {
        yield* keep(approved);
        yield* next(t);
        expect((yield* read).lane).toMatchObject({ _tag: "AwaitExamOk", pr: 9 });
        const old = w.prs.get(9)!;
        yield* say(t, { changes: NOTE, replan: true });
        // The old branch is still there: closing a PR does not delete it.
        expect(changedOn(origin, w.headOf(old))).toHaveLength(2);
        yield* keep([{ _tag: "Planned", plan: "Only the agents' rules change.", exam: [agents] }, { _tag: "PlanApproved" }]);
        yield* next(t);
        return yield* read;
      }),
    );
    expect(after.lane._tag).toBe("AwaitExamOk");
    if (after.lane._tag !== "AwaitExamOk") throw new Error("the new rule changes did not reach the owner");
    expect(after.lane.pr).not.toBe(9);
    const pull = w.prs.get(after.lane.pr)!;
    expect(pull.state).toBe("open");
    expect(w.headOf(pull)).toBe(after.lane.sha);
    expect(changedOn(origin, after.lane.sha)).toEqual([AGENTS]);
  }, SLOW);

  it("p13: the choices at the rule changes include dropping a listed change and going back to planning, each with its command", async () => {
    const { w, t } = atOwner();
    const shown = await w.run(
      Effect.gen(function* () {
        yield* keep(waiting);
        return yield* next(t);
      }),
    );
    expect(shown).toMatchObject({ mover: "person", step: "AwaitExamOk" });
    if (shown.mover !== "person") throw new Error("nobody was asked");
    const having = (...words: ReadonlyArray<string>) => shown.say.filter((line) => words.every((word) => line.includes(word)));
    expect(having("cut", "--note", "--drop")).toHaveLength(1);
    expect(having("changes", "--replan", "--note")).toHaveLength(1);
  });
});
