import { describe, expect, it } from "vitest";
import { type GithubContext, githubVerdict, joinedVerdict } from "./ci.ts";
import { type LocalRun, localAt } from "./local-checks.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);

const verified = (sha: string, state: "green" | "red"): LocalRun => ({
  asked: sha,
  at: sha,
  results: [
    { name: "typecheck", state: "green" },
    { name: "test", state },
  ],
});

const ctx = (name: string, kind: "check" | "status", required: boolean, state: "green" | "red" | "pending"): GithubContext => ({
  name,
  kind,
  required,
  state,
});

describe("local CI verdicts", () => {
  it("p10: only the verified head uses a result, even when another head shows a green cirak/checks status", () => {
    const runs = [verified(A, "green"), { asked: B, at: null, results: [{ name: "test", state: "green" as const }] }];
    expect(localAt(runs, A)).toBe("green");
    expect(localAt(runs, B)).toBe("pending");
    const shown = { contexts: [ctx("cirak/checks", "status", false, "green")], complete: true };
    expect(joinedVerdict(localAt(runs, B), githubVerdict(shown, "every"))).toBe("pending");
    expect(joinedVerdict(localAt(runs, B), null)).toBe("pending");
  });

  it("p11: the newest verified run at a head decides its local verdict", () => {
    expect(localAt([verified(A, "green"), verified(A, "red")], A)).toBe("red");
    expect(localAt([verified(A, "red"), verified(A, "green")], A)).toBe("green");
  });

  it("p13: an optional failing check or status makes every red while required stays green", () => {
    const withCheck = { contexts: [ctx("build", "check", true, "green"), ctx("lint", "check", false, "red")], complete: true };
    const withStatus = { contexts: [ctx("build", "check", true, "green"), ctx("deploy", "status", false, "red")], complete: true };
    for (const evidence of [withCheck, withStatus]) {
      expect(joinedVerdict("green", githubVerdict(evidence, "every"))).toBe("red");
      expect(joinedVerdict("green", githubVerdict(evidence, "required"))).toBe("green");
    }
  });

  it("p14: an empty selection or a running selected check leaves a green local run pending", () => {
    const none = { contexts: [], complete: true };
    const onlyOptional = { contexts: [ctx("lint", "check", false, "green")], complete: true };
    const running = { contexts: [ctx("build", "check", true, "pending"), ctx("lint", "check", false, "green")], complete: true };
    expect(joinedVerdict("green", githubVerdict(none, "every"))).toBe("pending");
    expect(joinedVerdict("green", githubVerdict(none, "required"))).toBe("pending");
    expect(joinedVerdict("green", githubVerdict(onlyOptional, "required"))).toBe("pending");
    expect(joinedVerdict("green", githubVerdict(running, "every"))).toBe("pending");
    expect(joinedVerdict("green", githubVerdict(running, "required"))).toBe("pending");
  });

  it("p15: a red counted source wins over a pending or unreadable one", () => {
    expect(joinedVerdict("red", "pending")).toBe("red");
    expect(joinedVerdict("red", "stuck")).toBe("red");
    expect(joinedVerdict("pending", "red")).toBe("red");
    expect(joinedVerdict("stuck", "red")).toBe("red");
    const partial = { contexts: [ctx("build", "check", true, "red")], complete: false };
    expect(githubVerdict(partial, "every")).toBe("red");
    expect(joinedVerdict("pending", githubVerdict(partial, "required"))).toBe("red");
  });

  it("p16: unreadable or incomplete GitHub evidence blocks even with a green or pending local run", () => {
    const partial = { contexts: [ctx("build", "check", true, "green")], complete: false };
    for (const mode of ["every", "required"] as const) {
      expect(githubVerdict(null, mode)).toBe("stuck");
      expect(githubVerdict(partial, mode)).toBe("stuck");
      expect(joinedVerdict("green", githubVerdict(partial, mode))).toBe("stuck");
      expect(joinedVerdict("pending", githubVerdict(null, mode))).toBe("stuck");
    }
  });
});
