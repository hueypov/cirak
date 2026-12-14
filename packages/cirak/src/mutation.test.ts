import { describe, expect, it } from "vitest";
import { idOf, placeIn } from "./mutant.ts";
import { isSource, readAnswered, sampleOf, spansOf, withMutant } from "./mutation.ts";
import { fileProblems } from "./testwriter.ts";

const add = (path: string, line: number, text = "x();") => ({ path, line, text });

describe("isSource", () => {
  it("takes TS and JS source, not tests, declarations or configs", () => {
    expect(["src/a.ts", "web/b.tsx", "lib/c.mjs"].every(isSource)).toBe(true);
    expect(["src/a.test.ts", "src/a.d.ts", "vitest.config.ts", "App/A.swift", "README.md"].some(isSource)).toBe(false);
  });
});

describe("spansOf", () => {
  it("joins the added source lines into spans, by file then line", () => {
    const added = [add("src/b.ts", 2), add("src/a.ts", 4), add("src/a.ts", 3), add("src/a.ts", 9), add("src/a.test.ts", 1)];
    expect(spansOf(added)).toEqual([
      { file: "src/a.ts", from: 3, to: 4 },
      { file: "src/a.ts", from: 9, to: 9 },
      { file: "src/b.ts", from: 2, to: 2 },
    ]);
  });
});

describe("sampleOf", () => {
  const items = Array.from({ length: 400 }, (_, i) => i);
  it("keeps everything that fits", () => expect(sampleOf(items.slice(0, 10), 1, 150)).toEqual(items.slice(0, 10)));
  it("draws the same sample for the same seed, in first order", () => {
    const once = sampleOf(items, 7, 150);
    expect(once).toHaveLength(150);
    expect(sampleOf(items, 7, 150)).toEqual(once);
    expect([...once].sort((a, b) => a - b)).toEqual(once);
    expect(sampleOf(items, 8, 150)).not.toEqual(once);
  });
});

describe("a mutant's id", () => {
  const m = { file: "src/a:b.ts", line: 3, column: 5, mutator: "EqualityOperator", replacement: "n >= 0" };
  it("is the same on every run, and differs by what it does", () => {
    expect(idOf(m)).toBe(idOf(m));
    expect(idOf(m)).toMatch(/^src\/a:b\.ts:3:5:[0-9a-f]{6}$/);
    expect(idOf({ ...m, replacement: "n <= 0" })).not.toBe(idOf(m));
  });
  it("names its file and line, read from the end", () => expect(placeIn(idOf(m))).toEqual({ file: "src/a:b.ts", line: 3 }));
});

describe("withMutant", () => {
  const text = "const a = 1;\nconst ok = n > 0 && b;\n";
  it("puts one mutant in by its place, and says what it replaced", () => {
    const put = withMutant(text, { mutatorName: "EqualityOperator", replacement: "n >= 0", location: { start: { line: 2, column: 12 }, end: { line: 2, column: 17 } } });
    expect(put).toEqual({ original: "n > 0", text: "const a = 1;\nconst ok = n >= 0 && b;\n" });
  });
  it("brackets a logical operator's new text", () => {
    const put = withMutant(text, { mutatorName: "LogicalOperator", replacement: "n > 0 || b", location: { start: { line: 2, column: 12 }, end: { line: 2, column: 22 } } });
    expect(put.text).toBe("const a = 1;\nconst ok = (n > 0 || b);\n");
  });
});

describe("readAnswered", () => {
  const survived = [
    { mutant: "src/a.ts:1:1:aaaaaa", mutator: "X", original: "a", replacement: "b" },
    { mutant: "src/a.ts:2:1:bbbbbb", mutator: "X", original: "a", replacement: "b" },
    { mutant: "src/a.ts:3:1:cccccc", mutator: "X", original: "a", replacement: "b" },
  ];
  const box = { includes: ["**/*.test.ts"], taken: ["src/a.test.ts"] };
  const read = (form: unknown) => readAnswered(form, survived, (files) => fileProblems(files, box));
  const answer = (mutant: string, answer: string, rest: object = {}) => ({ mutant, answer, test: null, file: null, why: null, ...rest });

  it("takes one answer per mutant, each test in a new file", () => {
    const got = read({
      files: [{ path: "src/a.mutants.test.ts", text: "..." }],
      answers: [
        answer("src/a.ts:1:1:aaaaaa", "test", { test: "kills it", file: "src/a.mutants.test.ts" }),
        answer("src/a.ts:2:1:bbbbbb", "cannot", { why: "same output" }),
        answer("src/a.ts:3:1:cccccc", "noise", { why: "only a log detail" }),
      ],
      gaps: [" the brief named no log rule ", ""],
    });
    expect("value" in got && got.value).toEqual({
      files: [{ path: "src/a.mutants.test.ts", text: "..." }],
      tests: [{ mutant: "src/a.ts:1:1:aaaaaa", file: "src/a.mutants.test.ts", test: "kills it" }],
      cannot: [{ mutant: "src/a.ts:2:1:bbbbbb", why: "same output" }],
      noise: [{ mutant: "src/a.ts:3:1:cccccc", why: "only a log detail" }],
      gaps: ["the brief named no log rule"],
    });
  });

  it("refuses a taken file, a missing answer, a test in no written file, and a cannot with no why", () => {
    const got = read({
      files: [{ path: "src/a.test.ts", text: "..." }],
      answers: [answer("src/a.ts:1:1:aaaaaa", "test", { test: "t", file: "src/other.test.ts" }), answer("src/a.ts:2:1:bbbbbb", "cannot")],
    });
    expect("refused" in got && got.refused).toContain("src/a.test.ts` exists already");
    expect("refused" in got && got.refused).toContain("not among the files you wrote");
    expect("refused" in got && got.refused).toContain("src/a.ts:3:1:cccccc has no answer");
    expect("refused" in got && got.refused).toContain("says cannot without why");
  });
});
