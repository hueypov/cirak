import { describe, expect, it } from "vitest";
import { briefOf, followUpOf } from "./briefs.ts";
import { type Config, defaults } from "./config.ts";
import { criteriaOf } from "./criteria.ts";

const repo = { owner: "o", name: "r" };
const brief = { criteria: criteriaOf(["it works"]), plan: "do it", tasks: [], deviations: [], properties: [], api: null, tests: null };
const build = { _tag: "Build", brief, task: 0 } as const;
const fix = { _tag: "Fix", brief, pr: 7, round: 1, opens: [], task: null, problem: { from: "review", findings: ["a.ts:1 — x — y"] } } as const;
const config: Config = {
  ...defaults,
  prefix: "hp/",
  rounds: 3,
  agents: { ...defaults.agents, build: { ...defaults.agents.build, model: "claude:claude-opus-5-5" }, fix: { ...defaults.agents.fix, model: "claude:claude-opus-5-5" } },
};
const info = { title: "Names", body: "Some words", url: "https://github.com/o/r/issues/3", open: true };

/** The prompt must not say the folder is on (a checkout of) a named branch: `cirak workspace` makes a detached worktree. */
const claimsBranch = (text: string) =>
  /\bon (the )?branch\b/i.test(text) || text.includes("hp/cirak-3") || /\bcheckout of\b[^\n]*\bbranch\b/i.test(text);

describe("the build and fix prompts' working folder", () => {
  it("describes the working folder as a detached copy, not a checkout of the lane branch", () => {
    const texts = [
      briefOf(build, repo, 3, info, config, []),
      briefOf(fix, repo, 3, info, config, []),
      followUpOf(fix, repo, 3, config, []).followUp!.message,
    ];
    for (const text of texts) {
      expect(claimsBranch(text)).toBe(false);
      expect(text).toMatch(/detached/i);
    }
  });
});
