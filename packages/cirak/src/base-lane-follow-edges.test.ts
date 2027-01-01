import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { describe, expect, it, vi } from "vitest";
import { BASE_PR, LOW, sh, world } from "./base-lane-start.test.ts";
import { Forge, layer as forgeLayer } from "./forge.ts";
import { apply, type Event, fold, type Rules, start } from "./lane.ts";
import { aheadOfBase, baseFor, fetchBase } from "./local.ts";
import { baseOf } from "./work.ts";

// The end of a lane's base (issue #139), where base-lane-follow.test.ts does not look: the other ways it can end, a run
// that stopped halfway, a conflict that stays after a squash, and the steps before the checks.

type World = ReturnType<typeof world>;
const tags = (events: ReadonlyArray<Event>) => events.map((e) => e._tag);
/** The lane waits for the merge's yes with its PR open; then `meanwhile` happens, and it runs on. */
const follow = (w: World, base: string, meanwhile: () => void, files?: Readonly<Record<string, string>>) =>
  w.run(Effect.gen(function* () {
    yield* w.build(base, files);
    yield* w.next();
    meanwhile();
    const step = yield* w.next();
    return { step, at: step.step === "Fix" ? yield* w.copy() : "", ...(yield* w.read()) };
  }));
const reasonOf = ({ lane }: { readonly lane: { readonly _tag: string } }) => (lane._tag === "Parked" && "reason" in lane ? String(lane.reason) : "");

describe("a lane whose base ends: the edges", { timeout: 120_000 }, () => {
  it("a base merged into another branch than the default one stops the lane", async () => {
    const w = world();
    const got = await follow(w, LOW, () => {
      w.push("other", { "other.ts": "other\n" }, "main");
      w.prs.set(BASE_PR, { ...w.prs.get(BASE_PR)!, base: "other" });
      w.land(BASE_PR, "merge", true);
    });
    expect(reasonOf(got)).toMatch(/cirak-139.*merged into other, not into main/);
    expect(baseOf(got.events)).toBe(LOW);
    expect(w.work()?.base).toBe(LOW);
  });

  it("a base that is gone with no PR stops the lane, and it goes on once the base is back", async () => {
    const w = world(true, "feature");
    w.prs.delete(BASE_PR);
    const tip = w.tip("feature");
    const got = await w.run(Effect.gen(function* () {
      yield* w.build("feature");
      sh(w.origin, "update-ref", "-d", "refs/heads/feature");
      yield* w.next();
      const stopped = yield* w.read();
      sh(w.origin, "update-ref", "refs/heads/feature", tip);
      yield* w.keep(142, { _tag: "Resumed" });
      yield* w.next();
      return { stopped, after: yield* w.read() };
    }));
    expect(reasonOf(got.stopped)).toContain("feature");
    expect(reasonOf(got.stopped)).toContain("gone from GitHub");
    expect(got.after.lane._tag).toBe("AwaitShipOk");
  });

  it("another branch that is merged and deleted moves the lane", async () => {
    const w = world(true, "feature");
    const { events } = await follow(w, "feature", () => w.land(BASE_PR, "merge", true));
    expect(baseOf(events)).toBeNull();
    expect(w.work()?.base).toBe("main");
  });

  it("commits of the base that its merged PR did not have never reach the default branch", async () => {
    const w = world(false, "develop");
    w.land(BASE_PR);
    const main = w.tip("main");
    w.push("develop", { "unmerged.ts": "not in the PR\n" });
    w.hooks.opened = () => void sh(w.origin, "update-ref", "-d", "refs/heads/develop");
    const got = await w.run(w.build("develop").pipe(Effect.andThen(w.next()), Effect.andThen(w.read())));
    expect(reasonOf(got)).toContain(`its merged PR #${BASE_PR} did not have`);
    expect(w.log.filter((l) => l.what === "merge")).toEqual([]);
    expect(w.tip("main")).toBe(main);
  });

  it("a PR that was pointed already, by GitHub or by a run that stopped, is no obstacle", async () => {
    const w = world();
    const { events } = await follow(w, LOW, () => {
      w.land(BASE_PR, "squash", true);
      const [n, pr] = [...w.prs].find(([, p]) => p.branch === "cirak-142")!;
      w.prs.set(n, { ...pr, base: "main" });
    });
    expect(tags(events).filter((t) => t === "BaseMoved")).toHaveLength(1);
    expect(w.work()?.base).toBe("main");
  });

  it("with ship.ask false the moved lane merges only its own change into the default branch, and closes its issue", async () => {
    const w = world(false);
    let squashed = "";
    w.hooks.opened = () => void (squashed = w.land(BASE_PR, "squash", true));
    const { lane, events } = await w.run(w.build(LOW).pipe(Effect.andThen(w.next()), Effect.andThen(w.read())));
    expect(lane._tag).toBe("Done");
    expect(w.log.filter((l) => l.what === "merge").map((l) => l.into)).toEqual(["main"]);
    expect(sh(w.origin, "diff", "--name-only", squashed, "main")).toBe("own.ts");
    expect(w.log.filter((l) => l.what === "closeIssue")).toHaveLength(1);
    // Only the base moved under the work, so the review of it still stands.
    expect(events.some((e) => e._tag === "ReviewPassed" && e.carried !== undefined)).toBe(true);
    expect(w.prompts).toHaveLength(1);
  });

  it("a conflict after a squash holds only the lane's own lines, and the fixer's command merges from the old base", async () => {
    const w = world();
    // The lane takes back a line of its base, and edits another that the default branch changes after the squash.
    const own = { "low.ts": "one lower\ntwo upper\nthree lower\n", "second.ts": "" };
    const { step, at, events } = await follow(w, LOW, () => {
      w.land(BASE_PR, "squash", true);
      w.push("main", { "low.ts": "one lower\ntwo again\nthree lower\n" });
    }, own);
    expect(events.find((e) => e._tag === "MainConflicts")).toMatchObject({ files: ["low.ts"] });
    const command = step.mover === "agent" ? /`git (merge [^`]+)`/.exec(step.brief)?.[1] : undefined;
    expect(command).toBeDefined();
    expect(() => sh(at, ...command!.split(" "))).toThrow();
    expect(sh(at, "diff", "--name-only", "--diff-filter=U")).toBe("low.ts");
    sh(at, "checkout", "--ours", "low.ts");
    sh(at, "add", "-A");
    sh(at, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--no-edit");
    expect(sh(at, "merge-base", "HEAD", w.tip("main"))).toBe(w.tip("main"));
    expect(sh(at, "show", "HEAD:second.ts")).toBe("");
    expect(sh(at, "diff", "--name-only", `${w.tip("main")}...HEAD`).split("\n")).toEqual(["low.ts", "second.ts"]);
  });

  it("a base that merges before the build moves the lane, which stays at its step and starts from the default branch", async () => {
    const w = world();
    const [lane, at, events] = await w.run(Effect.gen(function* () {
      yield* w.begin(LOW);
      yield* w.planned();
      w.land(BASE_PR, "squash", true);
      yield* w.next();
      const kept = yield* w.read();
      return [kept.lane, yield* w.copy(), kept.events] as const;
    }));
    expect(lane._tag).toBe("Build");
    expect(baseOf(events)).toBeNull();
    expect(sh(at, "rev-parse", "HEAD")).toBe(w.tip("main"));
  });

  it("the rule changes' open PR moves with the lane, and merges into the default branch", async () => {
    const w = world();
    const { events } = await w.run(Effect.gen(function* () {
      yield* w.begin(LOW);
      yield* w.keep(
        142,
        { _tag: "Triaged", doneWhen: ["posts work"] },
        { _tag: "Planned", plan: "Do the posts", exam: [{ path: "AGENTS.md", change: "Say to be kind", why: "It helps" }] },
        { _tag: "PlanApproved" },
      );
      yield* w.next();
      w.land(BASE_PR, "squash", true);
      yield* w.keep(142, { _tag: "ExamApproved" });
      yield* Effect.exit(w.next());
      return yield* w.read();
    }));
    expect(tags(events)).not.toContain("ExamRedo");
    expect(tags(events)).toContain("ExamMerged");
    expect(w.log.filter((l) => l.what === "merge").map((l) => l.into)).toEqual(["main"]);
  });
});

it("the real GitHub layer points a PR at another branch, and changes nothing else of it", async () => {
  vi.stubEnv("GITHUB_TOKEN", "test-token");
  const sent: Array<{ readonly method: string; readonly path: string; readonly body: unknown }> = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    sent.push({ method: request.method, path: new URL(request.url).pathname, body: await request.json() });
    return new Response(JSON.stringify({ number: 5 }), { status: 200, headers: { "content-type": "application/json" } });
  });
  await Effect.runPromise(
    Effect.flatMap(Forge, (forge) => forge.retargetPr!({ owner: "o", name: "r" }, 5, "main")).pipe(Effect.provide(forgeLayer), Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch)),
  ).finally(() => vi.unstubAllGlobals());
  expect(sent).toEqual([{ method: "PATCH", path: "/repos/o/r/pulls/5", body: { base: "main" } }]);
});

describe("BaseMoved before the checks are done", () => {
  const rules: Rules = { rounds: 3, askBeforeShip: false, mutation: false, testsFirst: false };
  const moved: Event = { _tag: "BaseMoved", from: LOW, pr: BASE_PR, held: "a".repeat(40) };
  const through = (...events: ReadonlyArray<Event>) => fold([{ _tag: "Triaged", doneWhen: ["x"] }, { _tag: "Planned", plan: "p" }, { _tag: "PlanApproved" }, ...events], rules);

  it("an earlier step stays as it is, and a fix of a conflict with the old base goes back to the checks", () => {
    for (const lane of [start, through(), through({ _tag: "Built" }), through({ _tag: "Built" }, { _tag: "ChecksFailed", sha: "a".repeat(40), output: "red" })])
      expect(apply(lane, moved, rules)).toEqual(lane);
    expect(apply(through({ _tag: "Built" }, { _tag: "MainConflicts", files: ["low.ts"] }), moved, rules)).toMatchObject({ _tag: "Check", round: 1 });
  });

  it("a stopped lane stays stopped, at its moved step; an ended one refuses it", () => {
    const shipping = through({ _tag: "Built" }, { _tag: "ChecksPassed", sha: "a".repeat(40) }, { _tag: "ReviewPassed", sha: "a".repeat(40) }, { _tag: "Published", pr: 20 });
    expect(apply(apply(shipping, { _tag: "Stuck", reason: "why" }, rules), moved, rules)).toMatchObject({ _tag: "Parked", reason: "why", from: { _tag: "Check", pr: 20 } });
    expect(() => apply(apply(shipping, { _tag: "Merged", sha: "b".repeat(40) }, rules), moved, rules)).toThrow(/does not take BaseMoved/);
  });

  it("work the owner took as it is stays taken, at the same commit", () => {
    const sha = "a".repeat(40);
    const stop = fold([{ _tag: "Triaged", doneWhen: ["x"] }, { _tag: "Planned", plan: "p" }, { _tag: "PlanApproved" }, { _tag: "Built" }, { _tag: "ChecksPassed", sha }, { _tag: "ReviewFailed", sha, findings: ["f"] }], { ...rules, rounds: 0 });
    const taken = [{ _tag: "TakenAsIs" }, { _tag: "ChecksPassed", sha }].reduce((lane, event) => apply(lane, event as Event, rules), stop);
    expect(taken._tag).toBe("Publish");
    expect(apply(taken, moved, rules)).toMatchObject({ _tag: "Check", taken: sha });
  });
});

it("a base that is gone from origin still tells a copy with no commit of its own from one with work", () => {
  const w = world();
  const base = baseFor(142, LOW);
  sh(w.root, "checkout", "-q", "--detach", fetchBase(w.root, base));
  sh(w.origin, "update-ref", "-d", `refs/heads/${LOW}`);
  expect(aheadOfBase(w.root, base)).toBe(0);
  sh(w.root, "commit", "-q", "--allow-empty", "-m", "Own work");
  expect(aheadOfBase(w.root, base)).toBe(1);
});
