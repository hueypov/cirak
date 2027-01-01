import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { BASE_PR, LOW, sh, world } from "./base-lane-start.test.ts";
import { type Config, defaults } from "./config.ts";
import { Forge } from "./forge.ts";
import type { Lane } from "./lane.ts";
import { laneRef } from "./local.ts";
import * as Work from "./work.ts";

// The gaps around the merge of a lane on another branch (issue #212): a base that ends while the merge waits for
// GitHub's checks, a shared lane whose branch got more work, and a PR merged by hand into the wrong branch.

type World = ReturnType<typeof world>;
const OWN = "cirak-142";
const RULES = `${OWN}-rules`;
const WRONG = "release-7";

const merges = (w: World) => w.log.filter((l) => l.what === "merge");
const reasonOf = (lane: Lane): string => (lane._tag === "Parked" ? lane.reason : "");
const filesOn = (w: World, branch: string) => sh(w.origin, "ls-tree", "--name-only", branch).split("\n");
const prFrom = (w: World, branch: string) => [...w.prs].find(([, p]) => p.branch === branch)![0];
/** Whether commit `older` is in the history of `newer` on GitHub. */
const holds = (w: World, newer: string, older: string) => sh(w.origin, "merge-base", older, newer) === older;

/** `next` in a repo that waits for GitHub's checks. `meanwhile` happens once, while the merge step waits for them. */
const nextWaiting = (w: World, ask: boolean, meanwhile: () => void) => {
  const config: Config = {
    ...defaults,
    prefix: "",
    github: "every",
    install: [],
    rounds: 3,
    checks: [{ name: "sound", run: ["true"] }],
    ship: { ...defaults.ship, ask },
    mutation: { ...defaults.mutation, on: false },
  };
  let waited = false;
  const githubChecks = () =>
    Effect.sync(() => {
      if (!waited) meanwhile();
      waited = true;
      return { complete: true, contexts: [{ name: "suite", kind: "check" as const, required: true, state: "green" as const }] };
    });
  return Effect.flatMap(Forge, (forge) =>
    Work.next({ repo: { owner: "acme", name: "web" }, issue: 142, root: w.root, config }).pipe(
      Effect.provideService(Forge, { ...forge, githubChecks } as unknown as Forge["Service"]),
    ),
  );
};

/** A lane on LOW goes from its build to its end, and `meanwhile` happens while its merge waits. */
const shipWhile = (w: World, meanwhile: () => void) =>
  w.run(w.build(LOW).pipe(Effect.andThen(nextWaiting(w, false, meanwhile)), Effect.andThen(w.read())));

/** A lane on LOW whose rule changes wait for the owner's yes. */
const untilRulesAsked = (w: World) =>
  Effect.gen(function* () {
    yield* w.begin(LOW);
    yield* w.keep(
      142,
      { _tag: "Triaged", doneWhen: ["posts work"] },
      { _tag: "Planned", plan: "Do the posts", exam: [{ path: "AGENTS.md", change: "Say to be kind", why: "It helps" }] },
      { _tag: "PlanApproved" },
    );
    yield* w.next();
    const { lane } = yield* w.read();
    if (lane._tag !== "AwaitExamOk") throw new Error(`the lane is at ${lane._tag}`);
  });

describe("a base that ends while the merge waits for GitHub's checks", { timeout: 120_000 }, () => {
  it("p1: after the base merged and stayed, the work merges into the default branch only", async () => {
    const w = world(false);
    let landed = "";
    const { lane } = await shipWhile(w, () => void (landed = w.land(BASE_PR)));
    expect(landed).not.toBe("");
    expect(w.tip(LOW)).not.toBe("");
    expect(merges(w).map((m) => m.into)).toEqual(["main"]);
    // The default branch, with the base's work, was taken in before that merge.
    expect(holds(w, merges(w)[0]!.head!, landed)).toBe(true);
    expect(w.work()).toMatchObject({ base: "main", state: "merged" });
    expect(filesOn(w, "main")).toContain("own.ts");
    expect(filesOn(w, LOW)).not.toContain("own.ts");
    expect(lane._tag, reasonOf(lane)).toBe("Done");
  });

  it("p2: after the base merged and was deleted, the lane goes on to the default branch with no stop", async () => {
    const w = world(false);
    const { lane, events } = await shipWhile(w, () => void w.land(BASE_PR, "merge", true));
    expect(w.tip(LOW)).toBe("");
    expect(events.flatMap((e) => (e._tag === "Stuck" ? [e.reason] : []))).toEqual([]);
    expect(Work.baseOf(events)).toBeNull();
    expect(merges(w).map((m) => m.into)).toEqual(["main"]);
    expect(lane._tag).toBe("Done");
  });

  it("p3: after the base's PR was closed without a merge, the lane merges nothing and says why", async () => {
    const w = world(false);
    const { lane } = await shipWhile(w, () => w.end(BASE_PR, "closed", null));
    expect(w.prs.get(BASE_PR)?.state).toBe("closed");
    expect(merges(w)).toEqual([]);
    expect(lane._tag).toBe("Parked");
    expect(reasonOf(lane)).toContain(LOW);
    expect(reasonOf(lane)).toContain(`#${BASE_PR}`);
    expect(reasonOf(lane)).toMatch(/closed/i);
  });

  it("p4: after the base merged, the rule changes merge into the default branch only", async () => {
    const w = world();
    let landed = "";
    const { events } = await w.run(
      Effect.gen(function* () {
        yield* untilRulesAsked(w);
        yield* w.keep(142, { _tag: "ExamApproved" });
        // Only the merge is the question here, not how the steps after it end.
        yield* Effect.exit(nextWaiting(w, true, () => void (landed = w.land(BASE_PR))));
        return yield* w.read();
      }),
    );
    expect(landed).not.toBe("");
    expect(merges(w).map((m) => m.into)).toEqual(["main"]);
    expect(w.prs.get(prFrom(w, RULES))).toMatchObject({ base: "main", state: "merged" });
    expect(filesOn(w, "main")).toContain("AGENTS.md");
    expect(filesOn(w, LOW)).not.toContain("AGENTS.md");
    expect(events.some((e) => e._tag === "ExamMerged")).toBe(true);
  });
});

const UPPER = "cirak-150";
const UPPER_PR = 30;

/** A lane is built and its branch shared with no PR; another lane's PR merges into that branch; then the lane runs on. */
const sharedThenMore = (w: World) =>
  Effect.gen(function* () {
    yield* w.build(undefined);
    const mine = sh(w.root, "rev-parse", laneRef(142));
    // What `cirak share` does to GitHub.
    sh(w.root, "push", "-q", "origin", `${mine}:refs/heads/${OWN}`);
    w.push(UPPER, { "upper.ts": "upper work\n" }, OWN);
    w.prs.set(UPPER_PR, { branch: UPPER, base: OWN, state: "open", merged: null });
    sh(w.origin, "symbolic-ref", `refs/pull/${UPPER_PR}/head`, `refs/heads/${UPPER}`);
    w.land(UPPER_PR);
    const theirs = w.tip(OWN);
    yield* w.next();
    const { lane } = yield* w.read();
    // Each of çırak's refs the stop names, with the commit it is at.
    const names = [...new Set(reasonOf(lane).match(/refs\/cirak\/[\w/-]+/g) ?? [])];
    const refs = names.map((ref) => ({ ref, sha: sh(w.root, "for-each-ref", "--format=%(objectname)", ref) }));
    return { lane, mine, theirs, refs };
  });

describe("a shared lane whose branch got another lane's work before its first push", { timeout: 120_000 }, () => {
  it("p5: the lane stops, names the refs of both works, and says to merge them and recheck", async () => {
    const w = world();
    const { lane, mine, theirs, refs } = await w.run(sharedThenMore(w));
    expect(lane._tag).toBe("Parked");
    const reason = reasonOf(lane);
    expect(reason).toContain(OWN);
    expect(reason).toMatch(/\bcommits?\b/i);
    expect(refs.map((r) => r.sha)).toEqual(expect.arrayContaining([mine, theirs]));
    expect(reason).toMatch(/\bmerge\b/i);
    expect(reason).toContain("--recheck");
    // Nothing was overwritten, and no PR was opened.
    expect(w.tip(OWN)).toBe(theirs);
    expect(w.work()).toBeUndefined();
  });

  it("p6: once the owner merges the named ref and rechecks, the PR opens with the work of both lanes", async () => {
    const w = world();
    const { lane, mine, theirs } = await w.run(
      Effect.gen(function* () {
        const stopped = yield* sharedThenMore(w);
        const named = stopped.refs.find((r) => r.sha === stopped.theirs);
        expect(named, `no ref with the other lane's work in: ${reasonOf(stopped.lane)}`).toBeDefined();
        sh(w.root, "checkout", "-q", "--detach", laneRef(142));
        sh(w.root, "merge", "-q", "--no-edit", named!.ref);
        sh(w.root, "update-ref", laneRef(142), "HEAD");
        sh(w.root, "checkout", "-q", "main");
        yield* w.keep(142, { _tag: "Resumed", recheck: true });
        yield* w.next();
        return { ...stopped, lane: (yield* w.read()).lane };
      }),
    );
    expect(w.work(), reasonOf(lane)).toMatchObject({ base: "main", state: "open" });
    expect(filesOn(w, OWN)).toEqual(expect.arrayContaining(["own.ts", "upper.ts"]));
    expect(holds(w, w.tip(OWN), mine)).toBe(true);
    expect(holds(w, w.tip(OWN), theirs)).toBe(true);
  });
});

/** Someone points the open PR from `branch` at WRONG, and merges it there. */
const mergeByHand = (w: World, branch: string) => {
  w.push(WRONG, { "release.ts": "release\n" }, "main");
  const pr = prFrom(w, branch);
  w.prs.set(pr, { ...w.prs.get(pr)!, base: WRONG });
  w.land(pr);
};

/** A lane on LOW whose PR is merged by hand into WRONG just before the merge step; `more` happens before that step too. */
const wrongThenShip = (w: World, more: () => void = () => {}) =>
  Effect.gen(function* () {
    yield* w.build(LOW);
    yield* w.next();
    mergeByHand(w, OWN);
    more();
    yield* w.keep(142, { _tag: "ShipApproved" });
    yield* w.next();
    return (yield* w.read()).lane;
  });

/** The stop says what happened to the PR, and gives a step that GitHub allows. */
const expectNewPrStep = (lane: Lane) => {
  expect(lane._tag).toBe("Parked");
  const reason = reasonOf(lane);
  expect(reason).toMatch(/\bmerged\b/i);
  expect(reason).toContain(WRONG);
  expect(reason).toContain(LOW);
  expect(reason).toMatch(/\bnew PR\b/i);
  expect(reason).not.toMatch(/\bmake (it|the PR|PR #\d+) go\b/i);
};

describe("a PR that was merged by hand into the wrong branch", { timeout: 120_000 }, () => {
  it("p7: at the merge step the stop names that branch and says to open a new PR", async () => {
    const w = world();
    expectNewPrStep(await w.run(wrongThenShip(w)));
    expect(merges(w)).toEqual([]);
  });

  it("p8: with a new commit on the base too, the stop says the same, also when the lane is back at its checks", async () => {
    const w = world();
    const [first, again] = await w.run(
      Effect.gen(function* () {
        const first = yield* wrongThenShip(w, () => void w.push(LOW, { "late.ts": "late\n" }));
        yield* w.keep(142, { _tag: "Resumed", recheck: true });
        yield* w.next();
        return [first, (yield* w.read()).lane] as const;
      }),
    );
    expectNewPrStep(first);
    expectNewPrStep(again);
    expect(merges(w)).toEqual([]);
  });

  it("p9: for the rule changes' PR the stop says to land them with a new PR, close the lane and start again", async () => {
    const w = world();
    const { lane, events } = await w.run(
      Effect.gen(function* () {
        yield* untilRulesAsked(w);
        mergeByHand(w, RULES);
        yield* w.keep(142, { _tag: "ExamApproved" });
        yield* w.next();
        return yield* w.read();
      }),
    );
    expect(events.some((e) => e._tag === "ExamMerged")).toBe(false);
    expectNewPrStep(lane);
    expect(reasonOf(lane)).toContain("--keep-issue");
    expect(reasonOf(lane)).toMatch(/\bstart/i);
  });
});
