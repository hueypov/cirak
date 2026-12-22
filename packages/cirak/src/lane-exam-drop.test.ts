import { describe, expect, it } from "vitest";
import { examCriteria } from "./exam.ts";
import { apply, type Event, fold, type Lane, type Rules } from "./lane.ts";

// Issue #77: the owner drops a listed rule change while the rule changes' PR waits on them.

const buildFirst: Rules = { rounds: 3, askBeforeShip: false, testsFirst: false, mutation: false };
const testsFirst: Rules = { ...buildFirst, testsFirst: true };
const sha = (c: string) => c.repeat(40);

const SETTINGS = ".cirak.toml";
const CI = ".cirak/workflows/ci.md";
const settings = { path: SETTINGS, change: "set the test command", why: "tests first needs it" };
const ci = { path: CI, change: "describe the nightly parser run", why: "the parser breaks at night" };
const PLAN = "Build the parser, then wire it in.";
const NOTE = "we keep hosted runs out of this ticket";

const planned: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["the parser keeps every line"] },
  {
    _tag: "Planned",
    plan: PLAN,
    exam: [settings, ci],
    properties: [
      {
        id: "p1",
        when: "a file is parsed",
        result: "every line is kept",
        why: "lost lines are lost data",
        behavior: "new",
        code: [{ file: "src/parser.ts", name: "parse" }],
      },
    ],
  },
  { _tag: "PlanApproved" },
];

/** One version of the rule changes on PR #9. */
const landed = (at: string, files: readonly [string, ...string[]] = [SETTINGS, CI]): Event => ({ _tag: "ExamLanded", pr: 9, sha: at, files });
const reviewed = (at: string): Event => ({ _tag: "ExamReviewed", sha: at });
const redo = (note: string): Event => ({ _tag: "ExamRedo", note });

/** The first version passed its review and waits on the owner. */
const waiting: ReadonlyArray<Event> = [...planned, landed(sha("a")), reviewed(sha("a"))];
/** The same after one trip back to the writer. */
const waitingAfterRedo: ReadonlyArray<Event> = [
  ...planned,
  landed(sha("a")),
  redo("the key is misspelt"),
  landed(sha("b")),
  reviewed(sha("b")),
];

const dropCi: Event = { _tag: "ExamCut", note: NOTE, drop: [CI] };
const dropAll: Event = { _tag: "ExamCut", note: NOTE, drop: [CI, SETTINGS] };

const planOf = (lane: Lane): string => {
  if (!("brief" in lane)) throw new Error(`a lane at ${lane._tag} has no brief`);
  return lane.brief.plan;
};

describe("the owner drops a listed rule change", () => {
  it("p1: a drop after an exam redo goes to the writer with the other change only, and no review criterion names the dropped path", () => {
    const before = fold(waitingAfterRedo, buildFirst);
    expect(before._tag).toBe("AwaitExamOk");

    const after = apply(before, dropCi, buildFirst);
    expect(after._tag).toBe("Exam");
    if (after._tag !== "Exam") throw new Error("not at the writer");
    expect(after.changes).toEqual([settings]);

    // The review makes its criteria from the list on the lane at the review, so read it there.
    const reviewing = apply(after, landed(sha("c"), [SETTINGS]), buildFirst);
    expect(reviewing._tag).toBe("ExamReview");
    if (reviewing._tag !== "ExamReview") throw new Error("not at the review");
    const criteria = examCriteria(reviewing.changes);
    expect(criteria).toHaveLength(1);
    expect(criteria[0]!.text).toContain(SETTINGS);
    expect(criteria.filter((c) => c.text.includes(CI))).toEqual([]);
  });

  it("p2: after a drop, the rest written, reviewed, approved and merged takes the lane to the tests or the build", () => {
    const events: ReadonlyArray<Event> = [
      ...waiting,
      dropCi,
      landed(sha("c"), [SETTINGS]),
      reviewed(sha("c")),
      { _tag: "ExamApproved" },
      { _tag: "ExamMerged", sha: sha("d") },
    ];
    expect(fold(events, buildFirst)._tag).toBe("Build");
    expect(fold(events, testsFirst)._tag).toBe("Tests");
  });

  it("p3: dropping every listed change goes straight to the tests, or to the build when no tests come first", () => {
    expect(fold([...waiting, dropAll], buildFirst)._tag).toBe("Build");
    expect(fold([...waiting, dropAll], testsFirst)._tag).toBe("Tests");
  });

  it("p4: a drop after two trips back to the writer goes to the writer and does not park", () => {
    const before = fold([...waitingAfterRedo, redo("keep the old key too"), landed(sha("c")), reviewed(sha("c"))], buildFirst);
    expect(before._tag).toBe("AwaitExamOk");
    expect(apply(before, dropCi, buildFirst)._tag).toBe("Exam");
  });

  it("p9: after a drop, the plan the later steps read opens with the dropped path and the owner's note", () => {
    const rest: ReadonlyArray<Event> = [
      landed(sha("c"), [SETTINGS]),
      reviewed(sha("c")),
      { _tag: "ExamApproved" },
      { _tag: "ExamMerged", sha: sha("d") },
    ];
    const lanes = [
      { lane: fold([...waiting, dropCi], buildFirst), dropped: [CI] },
      { lane: fold([...waiting, dropCi, ...rest], buildFirst), dropped: [CI] },
      { lane: fold([...waiting, dropAll], buildFirst), dropped: [CI, SETTINGS] },
    ];
    for (const { lane, dropped } of lanes) {
      const plan = planOf(lane);
      const at = plan.indexOf(PLAN);
      expect(at, lane._tag).toBeGreaterThan(0);
      const opening = plan.slice(0, at);
      for (const path of dropped) expect(opening, lane._tag).toContain(path);
      expect(opening, lane._tag).toContain(NOTE);
    }
  });
});
