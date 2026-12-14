import { describe, expect, it, vi } from "vitest";
import { criteriaOf } from "./criteria.ts";

const sha = "b".repeat(40);

describe("the reason a head with no GitHub checks is refused (#39, D9)", () => {
  it("tells the owner, freshly loaded, that GitHub runs no checks and to run setup-cirak or add a pull request workflow", async () => {
    // Load ready.ts afresh, so its message is read as the module is now, not as an earlier import left it.
    vi.resetModules();
    const { NO_CHECKS, readyRules, readyToMerge } = await import("./ready.ts");
    expect(NO_CHECKS).toBe(
      "GitHub runs no checks on this head: run setup-cirak to add workflows, or add one that runs on pull requests",
    );
    const answer = readyToMerge({
      pr: 3,
      sha,
      criteria: criteriaOf(["one"]),
      judged: [{ id: "c1", version: 1 }],
      head: sha,
      ci: "None",
      tested: "m",
      tip: "m",
    });
    const reasons = "not" in answer ? answer.not : [];
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(/no checks/);
    expect(reasons[0]).toMatch(/setup-cirak/);
    expect(reasons[0]).toMatch(/pull requests/);
    const rules = readyRules({ pr: 3, sha, head: sha, ci: "None", tested: "m", tip: "m" });
    expect("not" in rules ? rules.not.join("\n") : "").toMatch(/setup-cirak/);
  });
});
