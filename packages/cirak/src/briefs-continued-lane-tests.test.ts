import { expect, it } from "vitest";
import { briefOf } from "./briefs.ts";
import { defaults } from "./config.ts";
import { type Event, fold, type Rules } from "./lane.ts";
import { writtenFiles } from "./tests.ts";

// What the builder of a lane that continues existing work is told about the test writer (issue #204). Each lane is
// reached through its real events.

const repo = { owner: "acme", name: "web" };
const ISSUE = 8;
const SHA = "a".repeat(40);
const info = { title: "Posts", body: "Posts work.", url: "https://github.com/acme/web/issues/8", open: true };
const RULES: Rules = { rounds: 3, askBeforeShip: false, testsFirst: true, mutation: false };
const FILES = ["src/empty-post.test.ts", "src/long-post.test.ts"];

const SPLIT: ReadonlyArray<Event> = [
  { _tag: "Started", branch: "ada/cirak-8", from: { sha: SHA, pr: 7 } },
  { _tag: "Triaged", doneWhen: ["posts work", "pins work"] },
  {
    _tag: "Planned",
    plan: "Finish the work.",
    properties: [
      { id: "p1", when: "a post is made", result: "it is posted once", why: "else it posts twice", behavior: "new", code: [], task: 1 },
      { id: "p2", when: "a post is pinned", result: "it is on top", why: "else it is lost", behavior: "new", code: [], task: 2 },
    ],
    tasks: [
      { title: "Post", criteria: ["c1"], files: ["src/post.ts"] },
      { title: "Pin", criteria: ["c2"], files: ["src/pin.ts"] },
    ],
  },
  { _tag: "PlanApproved" },
];

/** The whole brief of the build `events` lead to, and its start: what stands under "Your work", before the plan. */
const builderAt = (events: ReadonlyArray<Event>, task: number) => {
  const lane = fold(events, RULES);
  expect(lane).toMatchObject({ _tag: "Build", task, brief: { continues: { branch: "ada/cirak-8" } } });
  if (lane._tag !== "Build") throw new Error(`the lane is at ${lane._tag}`);
  const text = briefOf(lane, repo, ISSUE, info, defaults, [], writtenFiles(events));
  const from = text.indexOf("# Your work");
  const to = text.indexOf("# The plan", from);
  expect(from, "the brief has its start").toBeGreaterThanOrEqual(0);
  expect(to, "the plan comes after the start").toBeGreaterThan(from);
  return { text, start: text.slice(from, to) };
};

it("p3: the second task's builder on a continued lane is told at the start which test files the test writer wrote, and not to change them", () => {
  const { text, start } = builderAt(
    [
      ...SPLIT,
      { _tag: "TaskBuilt" },
      { _tag: "ChecksPassed", sha: SHA },
      { _tag: "ReviewFailed", sha: SHA, findings: ["[bug] an empty post is taken"] },
      { _tag: "TestsWritten", sha: SHA, files: FILES, checked: [] },
      { _tag: "Fixed" },
      { _tag: "ChecksPassed", sha: SHA },
      { _tag: "ReviewPassed", sha: SHA },
    ],
    1,
  );
  for (const file of FILES) expect(start).toContain(file);
  expect(start).toMatch(/\b(do not|don't|never|must not|not to) (change|edit|touch)\b/i);
  expect(text).not.toMatch(/\bno test writer\b/i);
});

it("p4: the first builder on a continued lane with no test-writer files is told that no test writer ran, and to write the missing tests", () => {
  const { start } = builderAt(SPLIT, 0);
  expect(start).toMatch(/\bno test writer ran\b/i);
  expect(start).toMatch(/\bwrite\b[^.]*\btests\b[^.]*\bmissing\b|\bwrite\b[^.]*\bmissing tests\b/i);
});
