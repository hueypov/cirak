import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { LOW, sh, world } from "./base-lane-start.test.ts";

type World = ReturnType<typeof world>;
const through = (w: World) => w.run(w.build(LOW).pipe(Effect.andThen(w.next()), Effect.andThen(w.read())));
const merges = (w: World) => w.log.filter((l) => l.what === "merge");

describe("a lane on another branch: its PR and its merge", { timeout: 120_000 }, () => {
  it("p13: the work's PR is opened into the base", async () => {
    const w = world();
    await through(w);
    expect(w.work()?.base).toBe(LOW);
  });

  it("p14: the rule changes' PR is opened into the base", async () => {
    const w = world();
    await w.run(Effect.gen(function* () {
      yield* w.begin(LOW);
      yield* w.keep(
        142,
        { _tag: "Triaged", doneWhen: ["posts work"] },
        { _tag: "Planned", plan: "Do the posts", exam: [{ path: "AGENTS.md", change: "Say to be kind", why: "It helps" }] },
        { _tag: "PlanApproved" },
      );
      // Only the PR it opens is the question here, not how the review of it ends.
      yield* Effect.exit(w.next());
    }));
    expect([...w.prs.values()].filter((p) => p.branch === "cirak-142-rules").map((p) => p.base)).toEqual([LOW]);
  });

  it("p15: a PR pointed at the default branch by hand is not merged, and the lane stops", async () => {
    const w = world(false);
    const main = w.tip("main");
    w.hooks.opened = (n) => void w.prs.set(n, { ...w.prs.get(n)!, base: "main" });
    const { lane } = await through(w);
    expect(merges(w)).toEqual([]);
    expect(w.tip("main")).toBe(main);
    expect(lane._tag).toBe("Parked");
    if (lane._tag !== "Parked") return;
    expect(lane.reason).toContain("main");
    expect(lane.reason).toContain(LOW);
  });

  it("p16: the lane is done once merged into its base, and the default branch has no new commit", async () => {
    const w = world(false);
    const main = w.tip("main");
    const { lane } = await through(w);
    expect(lane._tag).toBe("Done");
    expect(merges(w).map((m) => m.into)).toEqual([LOW]);
    expect(sh(w.origin, "ls-tree", "--name-only", LOW).split("\n")).toContain("own.ts");
    expect(w.tip("main")).toBe(main);
  });

  it("p17: after that merge the issue stays open, and a comment names the branch", async () => {
    const w = world(false);
    await through(w);
    const merged = w.log.findIndex((l) => l.what === "merge" && l.into === LOW);
    expect(merged).toBeGreaterThan(-1);
    expect(w.log.filter((l) => l.what === "closeIssue")).toEqual([]);
    expect(w.log.slice(merged).some((l) => l.what === "comment" && l.issue === 142 && l.text?.includes(LOW))).toBe(true);
  });

  it("p18: a commit on the base after the review is taken in and checked before the merge", async () => {
    const w = world(false);
    let late = "";
    w.hooks.opened = () => void (late = w.push(LOW, { "late.ts": "late\n" }));
    const { events } = await through(w);
    const [merge] = merges(w);
    expect(merge?.into).toBe(LOW);
    expect(sh(w.origin, "merge-base", late, merge!.head!)).toBe(late);
    expect(events.some((e) => e._tag === "ChecksPassed" && e.sha === merge!.head)).toBe(true);
  });
});
