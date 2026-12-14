import { describe, expect, it } from "vitest";
import { briefOf } from "./briefs.ts";
import { type Config, defaults } from "./config.ts";
import { criteriaOf } from "./criteria.ts";

const repo = { owner: "o", name: "r" };
const brief = { criteria: criteriaOf(["it works"]), plan: "do it", tasks: [], deviations: [], properties: [], api: null, tests: null };
const build = { _tag: "Build", brief, task: 0 } as const;
const fix = { _tag: "Fix", brief, pr: 7, round: 1, opens: [], task: null, problem: { from: "review", findings: ["a.ts:1 — x — y"] } } as const;
const info = { title: "Names", body: "Some words", url: "https://github.com/o/r/issues/3", open: true };

const withChecks = (checks: Config["checks"]): Config => ({ ...defaults, checks });
const none = withChecks([]);
const one = withChecks([{ name: "lint", run: ["pnpm", "lint"] }]);
const two = withChecks([
  { name: "lint", run: ["pnpm", "lint"] },
  { name: "test", run: ["pnpm", "test"] },
]);

const broken = (text: string) => {
  // A bulleted list or "None." dropped into the middle of "At the end run {checks}. Fix what they find."
  expect(text).not.toMatch(/run None/);
  expect(text).not.toContain("None..");
  expect(text).not.toMatch(/run - `/);
  expect(text).not.toMatch(/`\.\s*Fix what they find/);
};

describe("the build and fix prompts' checks line", () => {
  it("reads as a correct sentence or list with no checks, one check, or several", () => {
    for (const lane of [build, fix]) {
      broken(briefOf(lane, repo, 3, info, none, []));
      const single = briefOf(lane, repo, 3, info, one, []);
      broken(single);
      expect(single).toContain("`pnpm lint`");
      const both = briefOf(lane, repo, 3, info, two, []);
      broken(both);
      expect(both).toContain("`pnpm lint`");
      expect(both).toContain("`pnpm test`");
    }
  });
});
