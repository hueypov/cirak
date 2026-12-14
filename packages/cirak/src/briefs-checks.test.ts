import { describe, expect, it } from "vitest";
import { briefOf, followUpOf } from "./briefs.ts";
import { type Config, defaults } from "./config.ts";
import { criteriaOf } from "./criteria.ts";

const repo = { owner: "o", name: "r" };
const brief = { criteria: criteriaOf(["it works"]), plan: "do it", tasks: [], deviations: [], properties: [], api: null, tests: null };
const fix = { _tag: "Fix", brief, pr: 7, round: 1, opens: [], task: null, problem: { from: "review", findings: ["a.ts:1 — x — y"] } } as const;
const same: Config = {
  ...defaults,
  agents: { ...defaults.agents, build: { ...defaults.agents.build, model: "claude:claude-opus-5-5" }, fix: { ...defaults.agents.fix, model: "claude:claude-opus-5-5" } },
};
const info = { title: "Names", body: "Some words", url: "https://github.com/o/r/issues/3", open: true };

describe("build brief's checks and follow-up ticket", () => {
  it("names each check's command in backticks", () => {
    const config: Config = { ...same, checks: [{ name: "lint", run: ["pnpm", "lint"] }] };
    const text = briefOf({ _tag: "Build", brief, task: 0 }, repo, 3, info, config, []);
    expect(text).toContain("The checks the change is held to:\n\n- `pnpm lint`\n\n");
  });

  it("points a follow-up fix back at the ticket in its build's brief", () => {
    const message = followUpOf(fix, repo, 3, same, []).followUp!.message;
    expect(message).toContain("# The ticket\n\nAs in your build's brief, above in this chat.");
  });
});
