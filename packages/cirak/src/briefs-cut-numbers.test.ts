import { describe, expect, it } from "vitest";
import { briefOf, followUpOf } from "./briefs.ts";
import { type Config, defaults } from "./config.ts";
import { apply, type Event, type Lane, type Rules, start } from "./lane.ts";

// What a brief says of the task numbers once the owner cut a task of a split plan (issue #209). Each lane is reached
// through its real events. The plan's text numbers its tasks, as a real one does. The words of a brief are free: a test
// only asks that the numbers and the reason are there, together.

const repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const SHA = "a".repeat(40);
const info = { title: "Notes", body: "Notes are wanted.", url: "https://github.com/acme/web/issues/58", open: true };
const MODEL = "claude:claude-opus-5-5";
/** Build and fix use one model, so a fix may go into the build's own chat. */
const config: Config = {
  ...defaults,
  agents: { ...defaults.agents, build: { ...defaults.agents.build, model: MODEL }, fix: { ...defaults.agents.fix, model: MODEL } },
};
/** One fix round, so a second red check stops the lane and the owner can cut. */
const RULES: Rules = { rounds: 1, askBeforeShip: false, testsFirst: true, mutation: false };

const PARTS = [
  { key: "alpha", title: "Post the notes" },
  { key: "beta", title: "Pin the notes" },
  { key: "gamma", title: "Colour the notes" },
  { key: "delta", title: "Sort the notes" },
] as const;
type Part = (typeof PARTS)[number];
const testFileOf = (p: Part) => `src/${p.key}.test.ts`;

/** The plan's text, with its tasks numbered as the owner approved them. */
const planOf = (n: number) => `Do the work.\n\n**Tasks**\n\n${PARTS.slice(0, n).map((p, i) => `${i + 1}. ${p.title}`).join("\n")}`;

/** From the done-when lines to the first task's build. Task i has the one line c<i>. */
const toBuild = (n: number): ReadonlyArray<unknown> => {
  const parts = PARTS.slice(0, n);
  return [
    { _tag: "Triaged", doneWhen: parts.map((p) => `${p.key}-line is met`) },
    {
      _tag: "Planned",
      plan: planOf(n),
      properties: parts.map((p, i) => ({
        id: `p${i + 1}`,
        when: `${p.key}-property is used`,
        result: "it works",
        why: "else it is lost",
        behavior: "new",
        code: [],
        task: i + 1,
      })),
      tasks: parts.map((p, i) => ({ title: p.title, criteria: [`c${i + 1}`], files: [`src/${p.key}.ts`] })),
    },
    { _tag: "PlanApproved" },
    {
      _tag: "TestsWritten",
      sha: SHA,
      files: parts.map(testFileOf),
      checked: [],
      held: { from: SHA, tasks: parts.slice(1).map((p, i) => ({ task: i + 2, files: [testFileOf(p)] })) },
    },
  ];
};

const BUILT = { _tag: "TaskBuilt" };
const FIXED = { _tag: "Fixed" };
const CHECKS_PASSED = { _tag: "ChecksPassed", sha: SHA };
const CHECKS_FAILED = { _tag: "ChecksFailed", sha: SHA, output: "it broke" };
const REVIEW_PASSED = { _tag: "ReviewPassed", sha: SHA };
const given = (p: Part) => ({ _tag: "TestsGiven", sha: SHA, files: [testFileOf(p)] });
const cut = (id: string) => ({ _tag: "ScopeCut", note: "Leave it out.", drop: [id] });
/** The first task's fix round is spent, and the owner cuts the second task's only line: one more fix round starts. */
const CUT_SECOND = [BUILT, CHECKS_FAILED, FIXED, CHECKS_FAILED, cut("c2")];
/** The first task passes, and the next one left in the plan gets its tests. */
const toNext = (p: Part) => [FIXED, CHECKS_PASSED, REVIEW_PASSED, given(p)];

const agentAt = (events: ReadonlyArray<unknown>, step: "Build" | "Fix", task: number | null) => {
  const lane = (events as ReadonlyArray<Event>).reduce<Lane>((at, e) => apply(at, e, RULES), start);
  expect(lane).toMatchObject({ _tag: step, task });
  if (lane._tag !== "Build" && lane._tag !== "Fix") throw new Error(`the lane is at ${lane._tag}`);
  return lane;
};
type At = ReturnType<typeof agentAt>;

const brief = (lane: At): string => briefOf(lane, repo, ISSUE, info, config, []);
const followUp = (lane: At): string => {
  const message = followUpOf(lane, repo, ISSUE, config, [], info).followUp?.message;
  if (message === undefined) throw new Error("no fix goes into the build's own chat");
  return message;
};

const sentencesOf = (text: string) => text.split(/(?<=[.!?])\s+|\n+/).filter(Boolean);

/**
 * One line has both numbers of a task, the one it has now and the one in the plan's text, not the wrong way round, and
 * that paragraph or one next to it speaks of the plan's tasks and of a cut. The words are free.
 */
const givesBoth = (text: string, now: number, inPlan: number): boolean => {
  const alone = (n: number) => new RegExp(`(?<![\\w-])${n}(?!\\w)`);
  const swapped = new RegExp(`\\b${inPlan} (now|here)\\b(?! (is|has|was|comes|carries))|\\bis now (task )?${inPlan}\\b`, "i");
  const blocks = text.split(/\n{2,}/);
  return blocks.some((block, i) => {
    const near = blocks.slice(Math.max(0, i - 1), i + 2).join("\n");
    return (
      block.split("\n").some((line) => alone(now).test(line) && alone(inPlan).test(line) && !swapped.test(line)) &&
      /\bcut/i.test(near) &&
      /\bplan/i.test(near) &&
      /\btasks?\b/i.test(near)
    );
  });
};

describe("the task numbers in a brief after the owner cut a task", () => {
  it("p1: the build brief of the plan's third task gives both its numbers, 2 now and 3 in the plan's text, and says a cut is why", () => {
    const text = brief(agentAt([...toBuild(3), ...CUT_SECOND, ...toNext(PARTS[2])], "Build", 1));
    expect(givesBoth(text, 2, 3)).toBe(true);
  });

  it("p2: a fix brief on the first task, in a new chat or the build's own, and one on the whole change give both numbers of the plan's third task and say a cut is why", () => {
    const first = agentAt([...toBuild(3), ...CUT_SECOND], "Fix", 0);
    const wholeFails = [
      { _tag: "Built" },
      CHECKS_PASSED,
      REVIEW_PASSED,
      { _tag: "ReviewFailed", sha: SHA, findings: ["[bug] an empty note is taken"] },
      { _tag: "TestsWritten", sha: SHA, files: ["src/found.test.ts"], checked: [] },
    ];
    const whole = agentAt([...toBuild(3), ...CUT_SECOND, ...toNext(PARTS[2]), ...wholeFails], "Fix", null);
    const texts = {
      "first task, new chat": brief(first),
      "first task, the build's own chat": followUp(first),
      "whole change, new chat": brief(whole),
      "whole change, the build's own chat": followUp(whole),
    };
    for (const [which, text] of Object.entries(texts)) expect(givesBoth(text, 2, 3), which).toBe(true);
  });

  it("p3: after two cuts at two stops, the build brief of the plan's fourth task says it is task 2 now and task 4 in the plan's text", () => {
    const twice = [...CUT_SECOND, FIXED, CHECKS_FAILED, cut("c3")];
    const text = brief(agentAt([...toBuild(4), ...twice, ...toNext(PARTS[3])], "Build", 1));
    expect(givesBoth(text, 2, 4)).toBe(true);
  });

  it("p4: when a cut leaves one task, its fix brief names it by its title and does not say the plan is split", () => {
    const lane = agentAt([...toBuild(2), ...CUT_SECOND], "Fix", 0);
    for (const [which, whole] of Object.entries({ "new chat": brief(lane), "the build's own chat": followUp(lane) })) {
      // The plan's own text has the title too, so it is left out here.
      const text = whole.replace(planOf(2), "");
      expect(text, which).toContain(PARTS[0].title);
      const split = sentencesOf(text).filter((s) => /\bsplit\b/i.test(s) && /\b(plan|tasks?)\b/i.test(s) && !/\b(not|no longer)\b/i.test(s));
      expect(split, which).toEqual([]);
    }
  });

  it("p5: with no cut, the second of three tasks is told of 3 tasks and that it is task 2, and nothing of a cut", () => {
    const text = brief(agentAt([...toBuild(3), BUILT, CHECKS_PASSED, REVIEW_PASSED, given(PARTS[1])], "Build", 1));
    expect(text).toMatch(/\bsplit\b[^.\n]*\b(3|three)\b[^.\n]*\btasks\b/i);
    expect(text).toMatch(/\btask (number |#)?2\b/i);
    expect(sentencesOf(text).filter((s) => /\bcut\b/i.test(s))).toEqual([]);
  });
});
