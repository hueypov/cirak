import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { describe, expect, it, vi } from "vitest";
import { LOW, world } from "./base-lane-start.test.ts";
import { Forge, layer as forgeLayer } from "./forge.ts";
import { wrongBranch } from "./ready.ts";

// A lane on another branch (issue #139), where base-lane-merge.test.ts does not look: the rule changes' merge, the
// question and the result, a lane without a base, and what GitHub's answer is read into.

type World = ReturnType<typeof world>;
const merges = (w: World) => w.log.filter((l) => l.what === "merge").map((m) => m.into);
const pointAt = (w: World, n: number, base: string) => void w.prs.set(n, { ...w.prs.get(n)!, base });

/** A lane on LOW whose rule changes wait for the owner's yes, then get it. `before` runs between the two. */
const rules = (w: World, before: (pr: number) => void = () => {}) =>
  w.run(Effect.gen(function* () {
    yield* w.begin(LOW);
    yield* w.keep(
      142,
      { _tag: "Triaged", doneWhen: ["posts work"] },
      { _tag: "Planned", plan: "Do the posts", exam: [{ path: "AGENTS.md", change: "Say to be kind", why: "It helps" }] },
      { _tag: "PlanApproved" },
    );
    const asked = yield* w.next();
    const { lane } = yield* w.read();
    if (lane._tag !== "AwaitExamOk") throw new Error(`the lane is at ${lane._tag}`);
    before(lane.pr);
    yield* w.keep(142, { _tag: "ExamApproved" });
    // Only the merge is the question here, not how the steps after it end.
    yield* Effect.exit(w.next());
    return { asked, ...(yield* w.read()) };
  }));

describe("a lane on another branch: the edges of its merge", { timeout: 120_000 }, () => {
  it("the rule changes merge into the base, and the question names it", async () => {
    const w = world();
    const main = w.tip("main");
    const { asked, events } = await rules(w);
    expect(asked).toMatchObject({ ask: expect.stringContaining(`Merge them into \`${LOW}\`?`) });
    expect(merges(w)).toEqual([LOW]);
    expect(w.tip("main")).toBe(main);
    expect(events.some((e) => e._tag === "ExamMerged")).toBe(true);
  });

  it("the rule changes' PR pointed at the default branch is not merged", async () => {
    const w = world();
    const { lane, events } = await rules(w, (pr) => pointAt(w, pr, "main"));
    expect(merges(w)).toEqual([]);
    expect(events.some((e) => e._tag === "ExamMerged")).toBe(false);
    expect(lane).toMatchObject({ _tag: "Parked", reason: expect.stringContaining(`goes into main, not into ${LOW}`) });
  });

  it("rule changes merged by hand into the default branch do not count as merged", async () => {
    const w = world();
    const { lane, events } = await rules(w, (pr) => {
      pointAt(w, pr, "main");
      w.end(pr, "merged", "d".repeat(40));
    });
    expect(events.some((e) => e._tag === "ExamMerged")).toBe(false);
    expect(lane).toMatchObject({ _tag: "Parked", reason: expect.stringContaining(`is merged, but the PR goes into main, not into ${LOW}`) });
  });

  it("the merge question and the result name the base, and a PR pointed back can merge", async () => {
    const w = world();
    const [asked, parked, done] = await w.run(Effect.gen(function* () {
      yield* w.build(LOW);
      const asked = yield* w.next();
      const pr = [...w.prs].find(([, p]) => p.branch === "cirak-142")![0];
      pointAt(w, pr, "main");
      yield* w.keep(142, { _tag: "ShipApproved" });
      yield* w.next();
      const parked = (yield* w.read()).lane;
      pointAt(w, pr, LOW);
      yield* w.keep(142, { _tag: "Resumed" });
      return [asked, parked, yield* w.next()] as const;
    }));
    expect(asked).toMatchObject({ step: "AwaitShipOk", ask: expect.stringContaining(`Merge it into \`${LOW}\`?`) });
    expect(parked).toMatchObject({ _tag: "Parked", reason: expect.stringContaining(`Make it go into ${LOW} on GitHub, then resume.`) });
    expect(done).toMatchObject({ step: "Done", result: expect.stringMatching(new RegExp(`into \`${LOW}\` as .*the issue stays open`)) });
    expect(merges(w)).toEqual([LOW]);
  });

  it("a lane without a base merges only into the default branch, and closes its issue", async () => {
    const plain = world(false);
    await plain.run(Effect.andThen(plain.build(undefined), plain.next()));
    expect(merges(plain)).toEqual(["main"]);
    expect(plain.log.filter((l) => l.what === "closeIssue")).toHaveLength(1);
    const moved = world(false, LOW, "moved");
    moved.hooks.opened = (n) => pointAt(moved, n, LOW);
    const { lane } = await moved.run(moved.build(undefined).pipe(Effect.andThen(moved.next()), Effect.andThen(moved.read())));
    expect(merges(moved)).toEqual([]);
    expect(lane).toMatchObject({ _tag: "Parked", reason: expect.stringContaining(`goes into ${LOW}, not into main`) });
  });
});

it("a PR whose base GitHub did not say is refused on another base only", () => {
  expect(wrongBranch({ goesInto: null, base: LOW })).toContain(LOW);
  expect(wrongBranch({ goesInto: null, base: null })).toBeNull();
  expect(wrongBranch({ goesInto: LOW, base: LOW })).toBeNull();
});

it("the real GitHub layer reads the branch a PR goes into", async () => {
  vi.stubEnv("GITHUB_TOKEN", "test-token");
  const pull = { html_url: "https://github.com/o/r/pull/5", state: "open", merged: false, merge_commit_sha: null, head: { sha: "a", ref: "cirak-8" }, base: { ref: LOW } };
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(pull), { status: 200, headers: { "content-type": "application/json" } }));
  const info = await Effect.runPromise(
    Effect.flatMap(Forge, (forge) => forge.pr({ owner: "o", name: "r" }, 5)).pipe(Effect.provide(forgeLayer), Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch)),
  ).finally(() => vi.unstubAllGlobals());
  expect(info).toMatchObject({ branch: "cirak-8", base: LOW });
});
