import { describe, expect, it } from "vitest";
import { claudeArgs, LeanError, outcomeOf, READ_TOOLS } from "./lean.ts";

const ask = {
  cwd: "/x",
  model: "claude:claude-opus-5-5",
  effort: null,
  budget: 1,
  tools: READ_TOOLS,
  prompt: "review it",
  form: { type: "object" },
  resume: null,
} as const;

describe("claudeArgs", () => {
  it("loads only the step's tools and nothing from the machine", () => {
    const args = claudeArgs(ask, "claude-opus-5-5");
    const at = (flag: string) => args[args.indexOf(flag) + 1];
    expect(at("--tools")).toBe("Read,Grep,Glob");
    expect(at("--setting-sources")).toBe("");
    expect(at("--mcp-config")).toBe('{"mcpServers":{}}');
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--disable-slash-commands");
    expect(at("--max-budget-usd")).toBe("1");
    expect(args).not.toContain("--resume");
  });

  it("goes on in a session when asked again", () => {
    const args = claudeArgs({ ...ask, resume: "s-1" }, "claude-opus-5-5");
    expect(args[args.indexOf("--resume") + 1]).toBe("s-1");
  });
});

describe("outcomeOf", () => {
  const usage = { input_tokens: 2, cache_creation_input_tokens: 5000, cache_read_input_tokens: 100, output_tokens: 50 };

  it("answers the form, its session and spend", () => {
    const done = outcomeOf(
      JSON.stringify({ subtype: "success", is_error: false, session_id: "s-1", total_cost_usd: 0.01, structured_output: { pass: true }, usage }),
    );
    expect(done).toEqual({ session: "s-1", form: { pass: true }, usd: 0.01, usage: { input: 2, cacheWrite: 5000, cacheRead: 100, output: 50 } });
  });

  it("tells a run that hit its budget from one that failed", () => {
    const budget = outcomeOf(JSON.stringify({ subtype: "error_max_budget_usd", is_error: true, session_id: "s", total_cost_usd: 1.02, usage }));
    expect(budget).toBeInstanceOf(LeanError);
    expect((budget as LeanError).kind).toBe("budget");
    expect((budget as LeanError).usd).toBe(1.02);
    const noForm = outcomeOf(JSON.stringify({ subtype: "success", is_error: false, session_id: "s", result: "hi" }));
    expect((noForm as LeanError).kind).toBe("failed");
    expect((outcomeOf("not json") as LeanError).kind).toBe("failed");
  });
});
