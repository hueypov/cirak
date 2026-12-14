import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { briefOf } from "./briefs.ts";
import { type Config, defaults } from "./config.ts";
import { criteriaOf } from "./criteria.ts";
import { EXAM_PATHS } from "./exam.ts";

const repo = { owner: "o", name: "r" };
const brief = { criteria: criteriaOf(["it works"]), plan: "do it", tasks: [], deviations: [], properties: [], api: null, tests: null };
const config: Config = { ...defaults, exam: ["/docs/rules/"] };
const info = { title: "Names", body: "Some words", url: "https://github.com/o/r/issues/3", open: true };

/** The text the build brief puts under "These paths are the exam:". */
const examSection = (text: string): string => {
  const start = text.indexOf("These paths are the exam:\n\n");
  expect(start, "the build brief has no exam paths section").toBeGreaterThanOrEqual(0);
  const rest = text.slice(start + "These paths are the exam:\n\n".length);
  const end = rest.indexOf("\n\nYou never add, change or delete a file there.");
  return end >= 0 ? rest.slice(0, end) : rest;
};

describe("build brief exam slot", () => {
  it("fills the exam slot with çırak's exam paths and the config's [exam] paths, not the test writer's files, and cites program.ts", () => {
    const none = examSection(briefOf({ _tag: "Build", brief, task: 0 }, repo, 3, info, config, []));
    expect(none).not.toBe("None.");
    for (const path of [...EXAM_PATHS, "/docs/rules/"]) expect(none).toContain(path);

    const withTests = { ...brief, tests: { files: ["src/only-a-test.test.ts"] } } as unknown as typeof brief;
    const tested = examSection(briefOf({ _tag: "Build", brief: withTests, task: 0 }, repo, 3, info, config, []));
    for (const path of [...EXAM_PATHS, "/docs/rules/"]) expect(tested).toContain(path);

    // The slot's line in briefs.ts has a comment just above it that cites where tea fills it.
    const source = readFileSync(fileURLToPath(new URL("./briefs.ts", import.meta.url)), "utf8").split("\n");
    const at = source.findIndex((line) => /^\s*exam:/.test(line));
    expect(at, "briefs.ts fills no exam slot").toBeGreaterThan(0);
    expect(source[at - 1]!).toMatch(/^\s*\/\/.*program\.ts:\d+/);
  });
});
