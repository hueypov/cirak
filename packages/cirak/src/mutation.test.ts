import { describe, expect, it } from "vitest";
import { isMutable, rangesOf, survivorsOf } from "./mutation.ts";

const add = (path: string, line: number, text = "x();") => ({ path, line, text });

describe("isMutable", () => {
  it("takes TS and JS source, not tests, declarations, configs or other languages", () => {
    expect(["src/a.ts", "web/b.tsx", "lib/c.mjs"].every(isMutable)).toBe(true);
    expect(["src/a.test.ts", "src/a.d.ts", "vitest.config.ts", "App/A.swift", "README.md"].some(isMutable)).toBe(false);
  });
});

describe("rangesOf", () => {
  it("joins added code lines into ranges, skipping blanks, comments and other files", () => {
    const added = [add("src/a.ts", 3), add("src/a.ts", 4), add("src/a.ts", 5, "  "), add("src/a.ts", 6, "// why"), add("src/a.ts", 9), add("src/a.test.ts", 1), add("src/b.ts", 2)];
    expect(rangesOf(added, 60, 1)).toEqual(["src/a.ts:3-4", "src/a.ts:9-9", "src/b.ts:2-2"]);
  });

  it("samples the same lines for the same seed when there are too many", () => {
    const added = Array.from({ length: 100 }, (_, i) => add("src/a.ts", i + 1));
    const once = rangesOf(added, 10, 7);
    expect(rangesOf(added, 10, 7)).toEqual(once);
    expect(once.reduce((n, r) => n + Number(r.split(":")[1]!.split("-")[1]) - Number(r.split(":")[1]!.split("-")[0]) + 1, 0)).toBe(10);
    expect(rangesOf(added, 10, 8)).not.toEqual(once);
  });
});

describe("survivorsOf", () => {
  const at = (line: number, column: number, end: number) => ({ start: { line, column }, end: { line, column: end } });
  const report = {
    files: {
      "src/a.ts": {
        source: 'const ok = n > 0;\nthrow new Error("bad input");\nreturn x;',
        mutants: [
          { mutatorName: "EqualityOperator", replacement: "n >= 0", status: "Survived", location: at(1, 12, 17) },
          { mutatorName: "StringLiteral", replacement: '""', status: "Survived", location: at(2, 17, 28) },
          { mutatorName: "BlockStatement", replacement: "{}", status: "NoCoverage", location: at(3, 1, 10) },
          { mutatorName: "BooleanLiteral", replacement: "false", status: "Killed", location: at(1, 1, 5) },
        ],
      },
    },
  };

  it("lists survivors and uncovered mutants with what changed, and leaves out error text", () => {
    expect(survivorsOf(report, "packages/p")).toEqual([
      "packages/p/src/a.ts:1 EqualityOperator: `n > 0` → `n >= 0`",
      "packages/p/src/a.ts:3 BlockStatement: `return x;` → `{}` (no test runs this line)",
    ]);
  });
});
