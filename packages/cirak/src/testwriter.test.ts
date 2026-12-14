import { describe, expect, it } from "vitest";
import { failuresOf, fileProblems, findingProperties, type Property, readRun, readWritten, type Report, resultsOf, saidOf } from "./testwriter.ts";

const box = { includes: ["**/*.test.ts", "fixtures/**"], taken: ["src/a.test.ts"] };

describe("fileProblems", () => {
  it("takes a new file where includes lets it be", () => expect(fileProblems([{ path: "src/b.test.ts", text: "" }, { path: "fixtures/x.json", text: "" }], box)).toEqual([]));
  it("refuses a file that exists, one outside includes, one outside the repo, and one written twice", () => {
    const problems = fileProblems(
      [
        { path: "src/a.test.ts", text: "" },
        { path: "src/a.ts", text: "" },
        { path: "../x.test.ts", text: "" },
        { path: "src/c.test.ts", text: "" },
        { path: "src/c.test.ts", text: "" },
      ],
      box,
    );
    expect(problems).toHaveLength(4);
    expect(problems.join("\n")).toMatch(/exists already[\s\S]*outside what you may write[\s\S]*not a plain path[\s\S]*written twice/);
  });
});

const property = (id: string, behavior: "new" | "existing"): Property => ({ id, when: "w", result: "r", why: "y", behavior, code: [] });
const properties = [property("p1", "new"), property("p2", "existing"), property("p3", "new")];

describe("readWritten", () => {
  const answer = (property: string, kind: string, rest: object = {}) => ({ property, kind, file: null, name: null, why: null, ...rest });
  it("reads each test and each property no test can check", () => {
    const got = readWritten(
      {
        files: [{ path: "src/b.test.ts", text: "..." }],
        answers: [answer("p1", "test", { file: "src/b.test.ts", name: "adds" }), answer("p2", "test", { file: "src/b.test.ts", name: "keeps" }), answer("p3", "cannot", { why: "UI only" })],
      },
      properties,
      box,
    );
    expect("value" in got && got.value.tests.map((t) => t.property)).toEqual(["p1", "p2"]);
    expect("value" in got && got.value.cannot).toEqual([{ property: "p3", why: "UI only" }]);
  });

  it("keeps the writer's plants and gaps, and puts them in the commit's words", () => {
    const got = readWritten(
      { files: [], answers: [answer("p1", "cannot", { why: "a" }), answer("p2", "cannot", { why: "b" }), answer("p3", "cannot", { why: "c" })], plants: ["plant x breaks law y"], gaps: [" no notes ", " "] },
      properties,
      box,
    );
    const drafted = "value" in got ? got.value : null;
    expect(drafted?.plants).toEqual(["plant x breaks law y"]);
    expect(drafted?.gaps).toEqual(["no notes"]);
    expect(saidOf(drafted!)).toBe("\n\nPlants:\n- plant x breaks law y\n\nGaps:\n- no notes");
    expect(saidOf({ gaps: [] })).toBe("");
  });
  it("refuses a property with no answer, or two", () => {
    const got = readWritten({ files: [], answers: [answer("p1", "cannot", { why: "a" }), answer("p1", "cannot", { why: "b" }), answer("p9", "cannot", { why: "c" })] }, properties, box);
    expect("refused" in got && got.refused).toMatch(/p9 is not a property[\s\S]*p1 has 2 answers[\s\S]*p2 has no answer/);
  });
});

const report = (results: Report["testResults"]): Report => ({ testResults: results });
const assertion = (title: string, status: string) => ({ title, fullName: `suite ${title}`, status, ancestorTitles: ["suite"] });

describe("resultsOf and readRun", () => {
  const drafted = {
    files: [],
    tests: [
      { property: "p1", file: "src/b.test.ts", name: "adds" },
      { property: "p2", file: "src/b.test.ts", name: "keeps" },
      { property: "p3", file: "src/c.test.ts", name: "loads" },
    ],
    cannot: [],
  };
  it("reads red, green, and a file that waits on code as red; a new one green or an existing one red is a surprise", () => {
    const r = report([
      { name: "/tmp/copy/src/b.test.ts", assertionResults: [assertion("adds", "passed"), assertion("keeps", "failed")] },
      { name: "/tmp/copy/src/c.test.ts", status: "failed", message: "Error: Failed to resolve import ./new.ts", assertionResults: [] },
    ]);
    const results = resultsOf(r, drafted.tests);
    expect(results).toEqual([
      { property: "p1", result: "green" },
      { property: "p2", result: "red" },
      { property: "p3", result: "red" },
    ]);
    const read = readRun(properties, drafted, results);
    expect("found" in read && read.found).toEqual([
      { property: "p1", for: "already_passes" },
      { property: "p2", for: "fails_on_base" },
    ]);
  });
  it("finds a test named by its describe path, joined with ' > '", () => {
    const nested = { title: "adds", fullName: "outer inner adds", status: "passed", ancestorTitles: ["outer", "inner"] };
    const r = report([{ name: "/tmp/copy/src/b.test.ts", assertionResults: [nested] }]);
    const named = (name: string) => resultsOf(r, [{ property: "p1", file: "src/b.test.ts", name }]);
    expect(named("outer > inner > adds")).toEqual([{ property: "p1", result: "green" }]);
    expect(named("inner > adds")).toEqual([{ property: "p1", result: "green" }]);
    expect(named("other > adds")).toEqual([]);
  });
  it("says which tests the run said nothing for", () => {
    const r = report([{ name: "/tmp/copy/src/c.test.ts", status: "failed", message: "SyntaxError: nope", assertionResults: [] }]);
    expect(readRun(properties, drafted, resultsOf(r, drafted.tests))).toEqual({ missing: ["p1", "p2", "p3"] });
  });
  it("names each failure by file, describe and title", () => {
    const r = report([{ name: "/tmp/copy/src/b.test.ts", assertionResults: [{ ...assertion("keeps", "failed"), failureMessages: ["AssertionError: 1 !== 2\n  at x"] }] }]);
    expect(failuresOf(r, "/tmp/copy")).toEqual(["src/b.test.ts > suite > keeps: AssertionError: 1 !== 2"]);
  });
});

describe("findingProperties", () => {
  it("makes one new property per finding, whose test must fail on the lane's head", () => {
    const props = findingProperties(["[bug] a — b", "[style] c — d"]);
    expect(props.map((p) => [p.id, p.behavior])).toEqual([["p1", "new"], ["p2", "new"]]);
    expect(props[1]?.when).toContain("[style] c — d");
    expect(readRun(props, { tests: [{ property: "p1", file: "x.test.ts", name: "a" }], cannot: [] }, [{ property: "p1", result: "green" }])).toEqual({
      checked: [{ property: "p1", result: "green" }],
      found: [{ property: "p1", for: "already_passes" }],
    });
  });
});
