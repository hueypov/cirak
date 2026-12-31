import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean, type LeanAsk, LeanError } from "./lean.ts";
import { saveLane } from "./local.ts";
import { logDirOf } from "./logs.ts";
import { Store, testLayer } from "./store.ts";
import { claim, next, rate, say, start, type Target } from "./work.ts";

// A lane closed with `--keep-issue` starts again on the same machine (issue #147). The store is the real one, in memory,
// and lives through every close and start of a test. GitHub and the model are stand-ins. Tests about saved commits and
// reviews use a real git project; the others use a plain folder.

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 8;
const URL = `https://github.com/o/r/issues/${ISSUE}`;
const ME = "ada-signed-in";
const BORA = "bora-other";
const PLAIN = { operator: false, issue: null };
const HOUR = 60 * 60_000;
const SHA = "9".repeat(40);

const config: Config = { ...defaults, rounds: 3, checks: [{ name: "ok", run: ["true"] }] };
const rules = rulesOf(config);

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-restart-"));
  vi.stubEnv("CIRAK_HOME", join(dir, "cirak-home"));
  vi.stubEnv("HOME", join(dir, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** A git project on main, with an origin that has main. */
const project = (): string => {
  const origin = join(dir, "origin.git");
  const root = join(dir, "r");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  sh(root, "config", "user.email", "t@t");
  sh(root, "config", "user.name", "t");
  sh(root, "config", "commit.gpgsign", "false");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "posts.ts"), "export const post = () => 0;\n");
  sh(root, "add", "-A");
  sh(root, "commit", "-q", "-m", "main");
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  return root;
};

/** A commit on top of main that changes the project's file, saved as the lane's own and never pushed. Answers its sha. */
const saveCommit = (root: string, text: string): string => {
  writeFileSync(join(root, "src", "posts.ts"), text);
  sh(root, "commit", "-q", "-a", "-m", "the lane");
  const sha = sh(root, "rev-parse", "HEAD");
  sh(root, "reset", "-q", "--hard", "HEAD~1");
  saveLane(root, { issue: ISSUE, branch: `cirak-${ISSUE}`, published: false }, sha);
  return sha;
};

/** The commit `ref` is at, or "" when there is no such ref. */
const refAt = (root: string, ref: string): string => sh(root, "for-each-ref", "--format=%(objectname)", ref);

/** GitHub, with the issue's assignees and comments kept. */
const github = () => {
  let assignees: Array<string> = [];
  const comments: Array<string> = [];
  const forge = Forge.of({
    login: () => Effect.succeed(ME),
    canonical: (r: Repo) => Effect.succeed(r),
    issue: () => Effect.succeed({ number: ISSUE, title: "Post once", body: "posts once", open: true, labels: [], url: URL, comments: [] }),
    assignees: () => Effect.sync(() => [...assignees]),
    assign: (_: Repo, __: number, login: string) =>
      Effect.sync(() => {
        if (!assignees.includes(login)) assignees.push(login);
      }),
    unassign: (_: Repo, __: number, logins: ReadonlyArray<string>) =>
      Effect.sync(() => {
        assignees = assignees.filter((a) => !logins.includes(a));
      }),
    comment: (_: Repo, __: number, body: string) =>
      Effect.sync(() => ({ url: `${URL}#issuecomment-${comments.push(body)}` })),
    setLabel: () => Effect.void,
    closeIssue: () => Effect.void,
  } as unknown as Forge["Service"]);
  return {
    forge,
    comments,
    /** From now on the issue is assigned to these people only. */
    assignTo: (...logins: ReadonlyArray<string>) => {
      assignees = [...logins];
    },
  };
};

/** A model that keeps each prompt and has no form to give. */
const runner = (prompts: Array<string>) =>
  Lean.of({
    run: (ask: LeanAsk) => {
      prompts.push(ask.prompt);
      return Effect.fail(new LeanError({ kind: "failed", why: "this fake runner gives no form", usd: null, usage: null }));
    },
  } as unknown as Lean["Service"]);

/** Runs `use` on one machine: one ledger, from first to last. */
const onMachine = <A>(use: Effect.Effect<A, unknown, Store | Forge | Lean>, hub = github(), prompts: Array<string> = []): Promise<A> => {
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
  return Effect.runPromise(
    use.pipe(
      Effect.provideService(Forge, hub.forge),
      Effect.provideService(Lean, runner(prompts)),
      Effect.provide(layer),
    ) as Effect.Effect<A, unknown>,
  );
};

const targetAt = (root: string): Target => ({ repo, issue: ISSUE, root, config });

const readLane = Effect.gen(function* () {
  return yield* (yield* Store).read(repo, ISSUE, rules);
});

const historyNow = Effect.gen(function* () {
  return yield* (yield* Store).history(repo, ISSUE);
});

/** Keeps these steps on the issue's lane, each on top of the lane as it is read then. */
const keep = (events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    for (const event of events) yield* store.append(repo, ISSUE, yield* store.read(repo, ISSUE, rules), event, rules);
  });

const close = (t: Target, keepIssue: boolean) =>
  Effect.gen(function* () {
    yield* say(t, { close: "wrong approach", keepIssue });
    expect((yield* readLane).lane._tag).toBe("Closed");
  });

/** Starts an operator on the issue, and checks a new lane began. */
const restart = (t: Target, operator: string) =>
  Effect.gen(function* () {
    yield* start(t, operator, PLAIN);
    expect((yield* readLane).lane._tag, "the lane after the start").toBe("Triage");
  });

const toBuild = (doneWhen: string): ReadonlyArray<Event> => [
  { _tag: "Triaged", doneWhen: [doneWhen] },
  { _tag: "Planned", plan: `The plan for: ${doneWhen}` },
  { _tag: "PlanApproved" },
];

/** Claude Code's log of one builder session for the issue, in the project folder's own log folder. */
const logBuilder = (root: string, session: string): void => {
  const logs = logDirOf(root, join(dir, "home", ".claude"));
  mkdirSync(logs, { recursive: true });
  const lines = [
    { type: "user", message: { content: `You are one step of çırak's lane for ${URL}\n\nStep: BUILD. Your copy` } },
    { type: "assistant", message: { id: `call-${session}`, model: "claude-test", usage: { input_tokens: 10, output_tokens: 5 } } },
  ];
  writeFileSync(join(logs, `${session}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n"));
};

describe("a lane closed with --keep-issue, started again on the same machine", { timeout: 60_000 }, () => {
  it("p1: an operator started on it gets a lane at triage, with no answers and no steps from the closed lane", async () => {
    const t = targetAt(dir);
    const { lane, events } = await onMachine(
      Effect.gen(function* () {
        yield* keep([{ _tag: "Asked", question: "Which feed?" }, { _tag: "Answered", answer: "The main feed" }, ...toBuild("posts once")]);
        expect((yield* readLane).lane._tag).toBe("Build");
        yield* close(t, true);
        yield* start(t, "new-operator", PLAIN);
        return yield* readLane;
      }),
    );
    expect(lane).toMatchObject({ _tag: "Triage", answers: [] });
    expect(events).toEqual([]);
  });

  it("p2: the issue's full history begins with every event of the closed lane, in order, then the new lane's", async () => {
    const t = targetAt(dir);
    const second: Event = { _tag: "Triaged", doneWhen: ["posts twice"] };
    const { closed, all } = await onMachine(
      Effect.gen(function* () {
        yield* keep(toBuild("posts once"));
        yield* close(t, true);
        const closed = yield* historyNow;
        yield* restart(t, "new-operator");
        yield* keep([second]);
        return { closed, all: yield* historyNow };
      }),
    );
    expect(closed.map((e) => e._tag)).toEqual(["Triaged", "Planned", "PlanApproved", "ClosedByOwner"]);
    expect(all.slice(0, closed.length)).toEqual(closed);
    // The step that restarted the lane is on the history too.
    expect(all.slice(closed.length).filter((e) => (e._tag as string) !== "Restarted")).toEqual([second]);
  });

  it("p3: the closed lane's commit is at refs/cirak/closed/<issue>/1 after the new lane saved its own", async () => {
    const root = project();
    const t = targetAt(root);
    const first = saveCommit(root, "export const post = () => 1;\n");
    await onMachine(
      Effect.gen(function* () {
        yield* keep(toBuild("posts once"));
        yield* close(t, true);
        yield* restart(t, "new-operator");
        expect(saveCommit(root, "export const post = () => 2;\n")).not.toBe(first);
      }),
    );
    expect(refAt(root, `refs/cirak/closed/${ISSUE}/1`)).toBe(first);
  });

  it("p4: after two closed lanes and a third start, each closed lane's commit is at its own ref", async () => {
    const root = project();
    const t = targetAt(root);
    const first = saveCommit(root, "export const post = () => 1;\n");
    const second = await onMachine(
      Effect.gen(function* () {
        yield* keep(toBuild("posts once"));
        yield* close(t, true);
        yield* restart(t, "second-operator");
        const sha = saveCommit(root, "export const post = () => 2;\n");
        yield* keep(toBuild("posts twice"));
        yield* close(t, true);
        yield* restart(t, "third-operator");
        return sha;
      }),
    );
    expect(second).not.toBe(first);
    expect(refAt(root, `refs/cirak/closed/${ISSUE}/1`)).toBe(first);
    expect(refAt(root, `refs/cirak/closed/${ISSUE}/2`)).toBe(second);
  });

  it("p5: a new operator gets the lane without a take-over while the old operator's hold still runs", async () => {
    const t = targetAt(dir);
    const { held, refusal, lease } = await onMachine(
      Effect.gen(function* () {
        const store = yield* Store;
        yield* keep(toBuild("posts once"));
        yield* claim(t, "old-operator", false, HOUR);
        yield* close(t, true);
        const held = (yield* store.lease(repo, ISSUE)).lease;
        const got = yield* start(t, "new-operator", PLAIN).pipe(Effect.result);
        return { held, refusal: got._tag === "Failure" ? got.failure.why : null, lease: (yield* store.lease(repo, ISSUE)).lease };
      }),
    );
    // The case holds: the close left the old operator's hold as it was.
    expect(held?.holder).toBe("old-operator");
    expect(refusal).toBeNull();
    expect(lease?.holder).toBe("new-operator");
    expect(lease?.until ?? 0).toBeGreaterThan(Date.now());
  });

  it("p6: a restarted lane that keeps another triage result is read at Plan with only the new done-when lines", async () => {
    const t = targetAt(dir);
    const { lane } = await onMachine(
      Effect.gen(function* () {
        yield* keep(toBuild("posts once"));
        yield* close(t, true);
        yield* restart(t, "new-operator");
        yield* keep([{ _tag: "Triaged", doneWhen: ["drafts are kept", "drafts can be deleted"] }]);
        return yield* readLane;
      }),
    );
    expect(lane._tag).toBe("Plan");
    if (lane._tag !== "Plan") return;
    expect(lane.criteria.map((c) => c.text)).toEqual(["drafts are kept", "drafts can be deleted"]);
  });

  it("p7: a lane closed without --keep-issue is still Closed with the same reason after an operator is started on it", async () => {
    const t = targetAt(dir);
    const { before, after } = await onMachine(
      Effect.gen(function* () {
        yield* keep(toBuild("posts once"));
        yield* close(t, false);
        const before = (yield* readLane).lane;
        // Whether the start itself is refused is not this test's question.
        yield* start(t, "new-operator", PLAIN).pipe(Effect.result);
        return { before, after: (yield* readLane).lane };
      }),
    );
    expect(after._tag).toBe("Closed");
    if (before._tag !== "Closed" || after._tag !== "Closed") return;
    expect(after.reason).toContain("wrong approach");
    expect(after.reason).toBe(before.reason);
  });

  it("p8: a start while the issue is assigned to another person is refused by name and leaves the lane Closed", async () => {
    const t = targetAt(dir);
    const hub = github();
    const { refusal, lane } = await onMachine(
      Effect.gen(function* () {
        yield* keep(toBuild("posts once"));
        yield* close(t, true);
        hub.assignTo(BORA);
        const got = yield* start(t, "new-operator", PLAIN).pipe(Effect.result);
        return { refusal: got._tag === "Failure" ? got.failure.why : null, lane: (yield* readLane).lane._tag };
      }),
      hub,
    );
    expect(refusal, "the start is refused").not.toBeNull();
    expect(refusal).toContain(BORA);
    expect((refusal ?? "").trim()).not.toMatch(/[\r\n]/);
    expect(lane).toBe("Closed");
  });

  it("p9: a noise rating from the closed lane does not call the new lane's finding at the same place noise", async () => {
    const root = project();
    const t = targetAt(root);
    const oldNoise = "[bug] src/posts.ts:1 — the old post is sent late — shows: ran it — wants: it is sent at once";
    const newReal = "[bug] src/posts.ts:1 — the new draft is lost — shows: ran it — wants: the draft is kept";
    const newNoise = "[tests-prove-it] src/posts.ts:1 — the new test could check the whole text — shows: read it — wants: the whole text";
    const upToReview = (doneWhen: string, findings: readonly [string, ...Array<string>]): ReadonlyArray<Event> => [
      ...toBuild(doneWhen),
      { _tag: "Built" },
      { _tag: "ChecksPassed", sha: SHA },
      { _tag: "ReviewFailed", sha: SHA, findings },
    ];
    const prompts: Array<string> = [];
    await onMachine(
      Effect.gen(function* () {
        yield* keep(upToReview("posts once", [oldNoise]));
        yield* rate(t, 1, "noise");
        yield* close(t, true);
        yield* restart(t, "new-operator");
        const head = saveCommit(root, "export const post = () => 2;\n");
        yield* keep(upToReview("drafts are kept", [newReal, newNoise]));
        // The owner's rating in the new lane shows that the prompt does carry ratings.
        yield* rate(t, 2, "noise");
        yield* keep([{ _tag: "Fixed" }, { _tag: "ChecksPassed", sha: head }]);
        expect((yield* readLane).lane._tag).toBe("Review");
        yield* Effect.exit(next(t));
      }),
      github(),
      prompts,
    );
    expect(prompts.length).toBeGreaterThan(0);
    // These findings have no saved ids, so the prompt can only name them as noise.
    expect(prompts[0]).toContain(newNoise);
    expect(prompts[0]).not.toContain(newReal);
  });

  it("p10: the issue's spend lists the closed lane's builder session and the new lane's, each once", async () => {
    const t = targetAt(dir);
    const buildSessions = Effect.gen(function* () {
      const spent = yield* (yield* Store).spent(repo, ISSUE);
      return spent.filter((s) => s.step === "Build").map((s) => s.session);
    });
    const { first, both } = await onMachine(
      Effect.gen(function* () {
        yield* keep(toBuild("posts once"));
        logBuilder(dir, "session-one");
        yield* close(t, true);
        yield* next(t);
        const first = yield* buildSessions;
        yield* restart(t, "new-operator");
        logBuilder(dir, "session-two");
        yield* keep([
          ...toBuild("posts twice"),
          { _tag: "Built", pr: 7 },
          { _tag: "ChecksPassed", sha: SHA },
          { _tag: "ReviewPassed", sha: SHA, judged: [{ id: "c1", version: 1 }] },
          { _tag: "Merged", sha: "c".repeat(40) },
        ]);
        expect((yield* readLane).lane._tag).toBe("Done");
        yield* next(t);
        return { first, both: yield* buildSessions };
      }),
    );
    // The case holds: the closed lane's builder spend was kept before the restart.
    expect(first).toEqual(["session-one"]);
    expect([...both].sort()).toEqual(["session-one", "session-two"]);
  });

  it("names the ref that keeps the closed lane's commits in the comment on the issue (issue #178)", async () => {
    const root = project();
    const t = targetAt(root);
    saveCommit(root, "export const post = () => 1;\n");
    const hub = github();
    await onMachine(
      Effect.gen(function* () {
        yield* keep(toBuild("posts once"));
        yield* close(t, true);
        yield* restart(t, "new-operator");
      }),
      hub,
    );
    const said = hub.comments.filter((c) => c.includes("started a new lane"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(`\`refs/cirak/closed/${ISSUE}/1\``);
  });

  /** Closes a lane, runs `spoil`, then starts an operator. Answers the refusal, or null, and the lane's step after. */
  const startAfter = (root: string, spoil: () => void) =>
    onMachine(
      Effect.gen(function* () {
        const t = targetAt(root);
        yield* keep(toBuild("posts once"));
        yield* close(t, true);
        spoil();
        const got = yield* start(t, "new-operator", PLAIN).pipe(Effect.result);
        return { refusal: got._tag === "Failure" ? got.failure.why : null, lane: (yield* readLane).lane._tag };
      }),
    );

  it("refuses the start, and changes no ref, when the closed lane's commits cannot be copied (issue #178)", async () => {
    const root = project();
    const saved = saveCommit(root, "export const post = () => 1;\n");
    const other = sh(root, "rev-parse", "main");
    const { refusal, lane } = await startAfter(root, () => sh(root, "update-ref", `refs/cirak/closed/${ISSUE}/1`, other));
    expect(refusal).toContain("could not keep the closed lane's commits");
    expect(lane).toBe("Closed");
    expect(refAt(root, `refs/cirak/lane/${ISSUE}`)).toBe(saved);
    expect(refAt(root, `refs/cirak/closed/${ISSUE}/1`)).toBe(other);
  });

  it("refuses the start, names the ref and leaves it as it is, when the saved lane cannot be read (issue #178)", async () => {
    const root = project();
    const file = join(root, ".git", "refs", "cirak", "lane", String(ISSUE));
    // A damaged file, an empty one, and one that names a commit the project does not have.
    for (const content of ["not a commit\n", "", `${"1".repeat(40)}\n`]) {
      saveCommit(root, "export const post = () => 1;\n");
      const { refusal, lane } = await startAfter(root, () => writeFileSync(file, content));
      const label = JSON.stringify(content);
      expect(refusal, label).toMatch(new RegExp(`could not keep the closed lane's commits: .*refs/cirak/lane/${ISSUE}\\b`));
      expect(lane, label).toBe("Closed");
      expect(readFileSync(file, "utf8"), label).toBe(content);
      rmSync(file);
    }
  });

  it("starts when the lane saved nothing, also while another issue's saved lane is damaged (issue #178)", async () => {
    const root = project();
    const lanes = join(root, ".git", "refs", "cirak", "lane");
    const got = await startAfter(root, () => {
      mkdirSync(lanes, { recursive: true });
      writeFileSync(join(lanes, `${ISSUE}0`), "not a commit\n");
    });
    expect(got).toEqual({ refusal: null, lane: "Triage" });
  });
});
