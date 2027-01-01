import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { BASE_PR, LOW, sh, world } from "./base-lane-start.test.ts";
import { apply, type Event, type Lane, type Rules, start } from "./lane.ts";
import { baseOf } from "./work.ts";

type World = ReturnType<typeof world>;
/** The lane waits for the merge's yes with its PR open; then `meanwhile` happens, and it runs on. */
const follow = (w: World, base: string, meanwhile: () => void, files?: Readonly<Record<string, string>>) =>
  w.run(Effect.gen(function* () {
    yield* w.build(base, files);
    yield* w.next();
    expect(w.work()?.base).toBe(base);
    meanwhile();
    yield* w.next();
    return yield* w.read();
  }));

describe("a lane whose base ends", { timeout: 120_000 }, () => {
  it("p19: a base merged and deleted moves the lane and its PR to the default branch", async () => {
    const w = world();
    const { events } = await follow(w, LOW, () => w.land(BASE_PR, "merge", true));
    expect(baseOf(events)).toBeNull();
    expect(w.work()).toMatchObject({ base: "main", state: "open" });
  });

  it("p20: after a squash merge main is taken in with no conflict, and the diff is the lane's own", async () => {
    const w = world();
    const own = { "low.ts": "one lower\ntwo upper\nthree lower\n", "own.ts": "own work\n" };
    const { events } = await follow(w, LOW, () => w.land(BASE_PR, "squash", true), own);
    expect(events.map((e) => e._tag)).not.toContain("MainConflicts");
    expect(sh(w.origin, "merge-base", "main", "cirak-142")).toBe(w.tip("main"));
    expect(sh(w.origin, "diff", "--numstat", "main...cirak-142").split("\n")).toEqual(["1\t1\tlow.ts", "1\t0\town.ts"]);
  });

  it("p21: a merged lane branch that was not deleted moves the lane too", async () => {
    const w = world();
    const { events } = await follow(w, LOW, () => w.land(BASE_PR));
    expect(w.tip(LOW)).not.toBe("");
    expect(baseOf(events)).toBeNull();
  });

  it("p22: another branch that is merged and still there stays the base", async () => {
    const w = world(true, "develop");
    const { events } = await follow(w, "develop", () => w.land(BASE_PR));
    expect(baseOf(events)).toBe("develop");
    expect(w.work()?.base).toBe("develop");
  });

  it("p23: a base closed without a merge stops the lane, and nothing is merged", async () => {
    const w = world(false);
    w.hooks.opened = () => w.end(BASE_PR, "closed", null);
    const { lane } = await w.run(w.build(LOW).pipe(Effect.andThen(w.next()), Effect.andThen(w.read())));
    expect(w.log.filter((l) => l.what === "merge")).toEqual([]);
    expect(lane._tag).toBe("Parked");
    if (lane._tag !== "Parked") return;
    expect(lane.reason).toContain(LOW);
    expect(lane.reason).toMatch(/closed/i);
  });
});

const A = "a".repeat(40);
const B = "b".repeat(40);
const moved = { _tag: "BaseMoved", from: LOW, pr: BASE_PR, held: A } as Event;
const mutated = { _tag: "Mutated", sha: A, found: 1, ran: 1, killed: 1, compileErrors: 0, known: 0, survived: [] } as Event;
const answered = { _tag: "MutantsAnswered", sha: A, files: [], killed: [], cannot: [{ mutant: "m1", why: "same" }], noise: [] } as unknown as Event;
const passed: Event = { _tag: "ReviewPassed", sha: A, judged: [{ id: "c1", version: 1 }] };
const task = { title: "t", criteria: ["c1"], files: ["own.ts"] };
/** The good way on from each step; a step takes the first one it can. */
const onward: ReadonlyArray<Event> = [
  { _tag: "Built" }, { _tag: "TaskBuilt" }, { _tag: "ChecksPassed", sha: A }, mutated, passed, { _tag: "Published", pr: 20 }, { _tag: "ShipApproved" }, { _tag: "Merged", sha: B },
];
const events: ReadonlyArray<Event> = [
  ...onward,
  { _tag: "Triaged", doneWhen: ["posts work"] },
  { _tag: "Planned", plan: "p" },
  { _tag: "Planned", plan: "p", tasks: [task, task] },
  { _tag: "PlanApproved" },
  { ...mutated, survived: [{ mutant: "m1" }] } as unknown as Event,
  answered,
  { ...answered, sha: B } as Event,
  { _tag: "MutantsLive" },
  { ...passed, disputes: ["q1 is wrong"] } as Event,
  { _tag: "DecisionKept" },
  { _tag: "MergeAsked", reasons: ["it needs a yes"] },
  { _tag: "MainMoved" },
];
const LATE: ReadonlyArray<string> = ["Mutate", "AnswerMutants", "AwaitMutantsOk", "Review", "AwaitDecision", "Publish", "AwaitShipOk", "Ship"];
type Apply = typeof apply;
const tried = (step: Apply, lane: Lane, event: Event, rules: Rules): Lane | null => {
  try {
    return step(lane, event, rules);
  } catch {
    return null;
  }
};

/** Every late step the events reach, under each setting, at which the law does not hold; and the steps seen. */
const broken = (step: Apply) => {
  const seen = new Set<string>();
  const notBack = new Set<string>();
  const notDone = new Set<string>();
  for (const mutation of [true, false])
    for (const askBeforeShip of [true, false]) {
      const rules: Rules = { rounds: 3, askBeforeShip, mutation, testsFirst: false };
      const known = new Map<string, Lane>([["", start]]);
      for (const lane of known.values()) {
        for (const event of events) {
          const to = tried(apply, lane, event, rules);
          if (to) known.set(JSON.stringify(to), to);
        }
        if (!LATE.includes(lane._tag)) continue;
        seen.add(lane._tag);
        let now = tried(step, lane, moved, rules);
        if (now?._tag !== "Check") notBack.add(lane._tag);
        for (let i = 0; i < 40 && now !== null && now._tag !== "Done"; i++) {
          const at: Lane = now;
          now = onward.reduce<Lane | null>((to, event) => to ?? tried(step, at, event, rules), null);
        }
        if (now?._tag !== "Done") notDone.add(lane._tag);
      }
    }
  return { seen: [...seen].sort(), notBack: [...notBack], notDone: [...notDone] };
};

describe("the law of BaseMoved", () => {
  it("p24: from each step between mutation and merge it goes back to the checks, and can still reach done", () => {
    expect(broken(apply)).toEqual({ seen: [...LATE].sort(), notBack: [], notDone: [] });
  });

  it("plant: a merge step that stays where it is breaks 'back to the checks'", () => {
    const planted: Apply = (lane, event, rules) => (event === moved && lane._tag === "Ship" ? lane : apply(lane, event, rules));
    expect(broken(planted)).toMatchObject({ notBack: ["Ship"], notDone: [] });
  });

  it("plant: a step that refuses the move breaks 'can still reach done'", () => {
    const planted: Apply = (lane, event, rules) => {
      if (event === moved && lane._tag === "AwaitMutantsOk") throw new Error("refused");
      return apply(lane, event, rules);
    };
    expect(broken(planted).notDone).toEqual(["AwaitMutantsOk"]);
  });
});
