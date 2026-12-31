import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { eventOfPlan } from "./intake.ts";
import { type Property, readWritten } from "./testwriter.ts";

// A split plan says which task each Property's test belongs to, and the test writer keeps the tasks' tests in files of
// their own (issue #171). Code holds a later task's files back, so it must know whose each file is.

const criteria = criteriaOf(["a post is made once", "a post can be pinned"]);
const repo = { exists: (path: string) => path === "src/posts.ts", isRule: () => false };

/** A plan form with two tasks, and one Property for each of `tasks`. */
const planOf = (tasks: ReadonlyArray<number | null>) => ({
  size: { small: false, why: "It has two parts." },
  plan: "Post once, then pin.",
  files: [
    { path: "src/posts.ts", new: false },
    { path: "src/pin.ts", new: true },
  ],
  covers: [
    { criterion: "c1", by: "the first part" },
    { criterion: "c2", by: "the second part" },
  ],
  properties: tasks.map((task, i) => ({
    when: `case ${i} happens`,
    result: `outcome ${i} is seen`,
    why: "else a post is lost",
    behavior: "new",
    code: [],
    tool: "test",
    task,
  })),
  noTestsWhy: null,
  api: null,
  exam: [],
  doneWhen: criteria.map(({ id, text }) => ({ id, text })),
  tasks: [
    { title: "post", criteria: ["c1"], files: ["src/posts.ts"] },
    { title: "pin", criteria: ["c2"], files: ["src/pin.ts"] },
  ],
  questions: [],
  gaps: [],
  pointers: [],
  jobs: [],
});

const readPlan = (tasks: ReadonlyArray<number | null>) => eventOfPlan(planOf(tasks), criteria, false, repo);

const property = (id: string, task: number) =>
  ({ id, when: `${id} happens`, result: "it is seen", why: "else it is lost", behavior: "new", code: [], task }) as Property;
const properties = [property("p1", 1), property("p2", 2), property("p3", 2)];
const box = { includes: ["**/*.test.ts", "fixtures/**"], taken: [] };

/** The writer's form: each Property's test in the file `where` gives, and `extra` files that no answer names. */
const writtenIn = (where: Readonly<Record<string, string>>, extra: ReadonlyArray<string> = []) => ({
  files: [...new Set([...Object.values(where), ...extra])].map((path) => ({ path, text: `// ${path}\n` })),
  answers: Object.entries(where).map(([id, file]) => ({ property: id, kind: "test", file, name: `${id} works`, why: null })),
  plants: [],
  gaps: [],
});
const refusalOf = (read: object): string => ("refused" in read ? String(read.refused) : "");

describe("the plan form of a split plan", () => {
  it("p5: a Property of a two-task plan with no task, or with a task the plan does not have, is refused by name", () => {
    expect(readPlan([1, 2])).toHaveProperty("event");
    for (const bad of [null, 0, 3]) {
      const refused = refusalOf(readPlan([1, bad]));
      expect(refused, `task ${bad}`).toMatch(/\b(Property 2|p2)\b/i);
      expect(refused, `task ${bad}`).not.toMatch(/\b(Property 1|p1)\b/i);
    }
  });

  it("p6: the planned event of a two-task plan keeps each Property's task number", () => {
    const read = readPlan([2, 1, 2]);
    expect(read).toHaveProperty("event");
    const event = "event" in read ? read.event : null;
    const kept = event?._tag === "Planned" ? (event.properties ?? []) : [];
    expect(kept.map((p) => (p as { readonly task?: number }).task)).toEqual([2, 1, 2]);
  });
});

describe("the test writer's answer for a split plan", () => {
  it("p7: one file with tests of two tasks is refused by its path", () => {
    const apart = { p1: "src/one.test.ts", p2: "src/two.test.ts", p3: "src/two.test.ts" };
    expect(readWritten(writtenIn(apart), properties, box)).toHaveProperty("value");
    const mixed = { p1: "src/mixed.test.ts", p2: "src/mixed.test.ts", p3: "src/two.test.ts" };
    expect(refusalOf(readWritten(writtenIn(mixed), properties, box))).toContain("src/mixed.test.ts");
  });

  it("p8: a file that no answer names as holding a test is refused by its path", () => {
    const apart = { p1: "src/one.test.ts", p2: "src/two.test.ts", p3: "src/three.test.ts" };
    expect(readWritten(writtenIn(apart), properties, box)).toHaveProperty("value");
    for (const helper of ["fixtures/shared.ts", "src/unnamed.test.ts"])
      expect(refusalOf(readWritten(writtenIn(apart, [helper]), properties, box)), helper).toContain(helper);
  });
});
