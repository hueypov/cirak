import { describe, expect, it } from "vitest";
import { addedLines, examCriteria, examReasons, readExam } from "./exam.ts";

const diff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -3,0 +4,2 @@ fn
+  // Stryker disable next-line all
+  return x;
@@ -10 +12 @@
-old
+new
diff --git a/gone.ts b/gone.ts
--- a/gone.ts
+++ /dev/null
@@ -1 +0,0 @@
-// Stryker disable all
`;

describe("addedLines", () => {
  it("numbers each added line in the new text, and skips deleted files", () => {
    expect(addedLines(diff)).toEqual([
      { path: "src/a.ts", line: 4, text: "  // Stryker disable next-line all" },
      { path: "src/a.ts", line: 5, text: "  return x;" },
      { path: "src/a.ts", line: 12, text: "new" },
    ]);
  });
});

describe("examReasons", () => {
  it("names changed rule files, settings and workflows, and added Stryker disables", () => {
    const files = ["src/a.ts", "AGENTS.md", "pkg/CLAUDE.md", ".github/workflows/ci.yml", ".cirak.toml", "docs/x.md"];
    expect(examReasons(files, diff, [])).toEqual([
      "it changes files that judge the work: AGENTS.md, pkg/CLAUDE.md, .github/workflows/ci.yml, .cirak.toml",
      "it switches mutants off: src/a.ts:4",
    ]);
  });

  it("takes the repo's own paths too, and is empty for a plain change", () => {
    expect(examReasons(["docs/x.md"], "", [])).toEqual([]);
    expect(examReasons(["test/fixtures/golden.json"], "", ["/test/fixtures/"])).toEqual([
      "it changes files that judge the work: test/fixtures/golden.json",
    ]);
  });
});

describe("readExam", () => {
  const changes = [{ path: "AGENTS.md", change: "x", why: "y" }, { path: ".cirak.toml", change: "x", why: "y" }];
  it("takes each listed file, whole", () => {
    const files = [{ path: "AGENTS.md", text: "a" }, { path: ".cirak.toml", text: "b" }];
    expect(readExam({ files }, changes)).toEqual({ value: files });
  });
  it("refuses a file not listed, one written twice, and one left out", () => {
    const got = readExam({ files: [{ path: "AGENTS.md", text: "a" }, { path: "AGENTS.md", text: "b" }, { path: "src/a.ts", text: "c" }] }, changes);
    expect("refused" in got && got.refused).toMatch(/src\/a\.ts` is not a change[\s\S]*AGENTS\.md` is written twice[\s\S]*\.cirak\.toml` is listed/);
  });
});

describe("examCriteria", () => {
  it("makes one line per change, in the plan's order, as c1, c2…", () => {
    const got = examCriteria([
      { path: "AGENTS.md", change: "ask for a changeset", why: "releases need one" },
      { path: ".oxlintrc.json", change: "turn on no-floating-promises", why: "lost errors" },
    ]);
    expect(got.map((c) => [c.id, c.version])).toEqual([
      ["c1", 1],
      ["c2", 1],
    ]);
    expect(got[0]!.text).toBe("When a reviewer reads `AGENTS.md` on this PR, it does this: ask for a changeset, because releases need one");
  });
});
