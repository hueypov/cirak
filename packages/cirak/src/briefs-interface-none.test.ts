import { describe, expect, it } from "vitest";
import { briefOf } from "./briefs.ts";
import { type Config, defaults } from "./config.ts";
import { criteriaOf } from "./criteria.ts";

const repo = { owner: "o", name: "r" };
const brief = { criteria: criteriaOf(["it works"]), plan: "do it", tasks: [], deviations: [], properties: [], api: null, tests: null };
const same: Config = {
  ...defaults,
  agents: { ...defaults.agents, build: { ...defaults.agents.build, model: "claude:claude-opus-5-5" }, fix: { ...defaults.agents.fix, model: "claude:claude-opus-5-5" } },
};
const info = { title: "Names", body: "Some words", url: "https://github.com/o/r/issues/3", open: true };

describe("build brief's interface slot", () => {
  it("says None. when the plan has no api", () => {
    const text = briefOf({ _tag: "Build", brief, task: 0 }, repo, 3, info, same, []);
    expect(text).toContain("Names the tests expect:\n\nNone.\n\nWhere to start:");
  });
});
