import { expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { isRuleOf } from "./exam.ts";
import { eventOfPlan } from "./intake.ts";

// Which decision records a plan may list, and where (issue #132).

const criteria = criteriaOf(["jobs wait in a queue"]);
const CODE = "src/queue.ts";
const OLD_RECORD = ".kalfa/decisions/0003-keep-one-process.md";
const SETTINGS = ".kalfa/kalfa.toml";
const onMain = [CODE, OLD_RECORD, SETTINGS];

type File = { readonly path: string; readonly new: boolean };

/** A plan that is fine in every other way, with these files beside the code, and these rule changes. */
const answerTo = (files: ReadonlyArray<File>, exam: ReadonlyArray<string> = []) => {
  const all: ReadonlyArray<File> = [{ path: CODE, new: false }, ...files];
  const form = {
    size: { small: false, why: "it changes how jobs run" },
    plan: "- put each job in a queue",
    files: all,
    covers: [{ criterion: "c1", by: "the queue" }],
    properties: [{ when: "two jobs come in", result: "the second one waits", why: "else they clash", behavior: "new", code: [] }],
    noTestsWhy: null,
    api: null,
    exam: exam.map((path) => ({ path, change: "Say why jobs wait in a queue", why: "the choice is hard to reverse" })),
    doneWhen: criteria.map((c) => ({ id: c.id, text: c.text })),
    tasks: [{ title: "All of it", criteria: ["c1"], files: all.map((f) => f.path) }],
  };
  return eventOfPlan(form, criteria, false, { exists: (path) => onMain.includes(path), isRule: isRuleOf([]) });
};

/** Why the plan was refused; fails the test when it was not. */
const refusalOf = (answer: ReturnType<typeof answerTo>): string => {
  expect(answer).toHaveProperty("refused");
  return "refused" in answer ? answer.refused : "";
};

it("p1: a plan with one new draft record in files is accepted, keeps its path, and shows it to the owner", () => {
  for (const path of [".kalfa/decisions/0000-use-a-queue.md", ".decisions/0000-use-a-queue.md"]) {
    const answer = answerTo([{ path, new: true }]);
    expect(answer).toMatchObject({ event: { _tag: "Planned", record: path } });
    if (!("event" in answer) || answer.event._tag !== "Planned") throw new Error("not a plan");
    expect(answer.event.plan).toContain(path);
  }
});

it("p2: two new records, a new record under another number, or one among the rule changes is refused by its path", () => {
  const pairs = [
    [".decisions/0000-use-a-queue.md", ".decisions/0000-drop-the-cron.md"],
    [".kalfa/decisions/0000-use-a-queue.md", ".kalfa/decisions/0000-drop-the-cron.md"],
    [".kalfa/decisions/0000-use-a-queue.md", ".decisions/0000-drop-the-cron.md"],
  ];
  for (const pair of pairs) {
    const why = refusalOf(answerTo(pair.map((path) => ({ path, new: true }))));
    expect(pair.some((path) => why.includes(path))).toBe(true);
  }
  for (const path of [".decisions/0004-use-a-queue.md", ".kalfa/decisions/0004-use-a-queue.md"])
    expect(refusalOf(answerTo([{ path, new: true }]))).toContain(path);
  for (const path of [".kalfa/decisions/0000-use-a-queue.md", ".kalfa/decisions/0004-use-a-queue.md"])
    expect(refusalOf(answerTo([], [path]))).toContain(path);
});

it("p3: an edit to an existing record, or any other .kalfa/ file, in files is refused as a rule change", () => {
  const files: ReadonlyArray<File> = [
    { path: OLD_RECORD, new: false },
    { path: SETTINGS, new: false },
    { path: ".kalfa/notes.md", new: true },
  ];
  for (const file of files) {
    const why = refusalOf(answerTo([file]));
    expect(why).toContain(file.path);
    expect(why).toMatch(/\bexam\b/);
  }
});
