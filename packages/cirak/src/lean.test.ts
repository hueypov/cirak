import { describe, expect, it } from "vitest";
import { claudeArgs, codexArgs, codexOutcomeOf, LeanError, looseAnswer, outcomeOf, READ_TOOLS, strictForm } from "./lean.ts";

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

  it("leaves the prompt off the command line, which Windows caps at 32,767 characters", () => {
    const prompt = "x".repeat(40_000);
    expect(claudeArgs({ ...ask, prompt }, "claude-opus-5-5").join(" ")).not.toContain(prompt);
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

describe("codexArgs", () => {
  const codexAsk = { ...ask, model: "codex:gpt-6.2-sol", effort: "medium" } as const;

  it("reads only, loads nothing of the owner's, and takes the prompt on stdin", () => {
    const args = codexArgs(codexAsk, "gpt-6.2-sol", "/t/form.json");
    expect(args.slice(0, 3)).toEqual(["exec", "-m", "gpt-6.2-sol"]);
    expect(args).toContain('sandbox_mode="read-only"');
    expect(args).toContain('approval_policy="never"');
    expect(args).toContain('model_reasoning_effort="medium"');
    expect(args).toContain("--ignore-user-config");
    expect(args).toContain("--ignore-rules");
    expect(args[args.indexOf("--output-schema") + 1]).toBe("/t/form.json");
    expect(args.at(-1)).toBe("-");
    expect(args).not.toContain("resume");
  });

  it("goes on in a session when asked again", () => {
    expect(codexArgs({ ...codexAsk, resume: "t-1" }, "gpt-6.2-sol", "/f").slice(0, 3)).toEqual(["exec", "resume", "t-1"]);
  });
});

describe("strictForm and looseAnswer", () => {
  const form = {
    type: "object",
    properties: {
      a: { type: "string" },
      b: { type: "array", items: { type: "object", properties: { c: { type: "integer" }, d: { type: "string" } }, required: ["c"] } },
      e: { type: ["string", "null"] },
    },
    required: ["a", "e"],
  };

  it("makes every key required and the optional ones nullable", () => {
    expect(strictForm(form)).toEqual({
      type: "object",
      properties: {
        a: { type: "string" },
        b: {
          anyOf: [
            {
              type: "array",
              items: {
                type: "object",
                properties: { c: { type: "integer" }, d: { anyOf: [{ type: "string" }, { type: "null" }] } },
                required: ["c", "d"],
                additionalProperties: false,
              },
            },
            { type: "null" },
          ],
        },
        e: { type: ["string", "null"] },
      },
      required: ["a", "b", "e"],
      additionalProperties: false,
    });
  });

  it("leaves out an optional key given as null, deep down too, and keeps a required null", () => {
    expect(looseAnswer(form, { a: "x", b: [{ c: 1, d: null }, { c: 2, d: "y" }], e: null })).toEqual({
      a: "x",
      b: [{ c: 1 }, { c: 2, d: "y" }],
      e: null,
    });
    expect(looseAnswer(form, { a: "x", b: null, e: "z" })).toEqual({ a: "x", e: "z" });
  });
});

describe("codexOutcomeOf", () => {
  const lines = (...events: ReadonlyArray<object>) => events.map((e) => JSON.stringify(e)).join("\n");
  const form = { type: "object", properties: { pass: { type: "boolean" }, note: { type: "string" } }, required: ["pass"] };
  const usage = { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 30 };

  it("answers the last message as the form, with its thread and tokens", () => {
    const done = codexOutcomeOf(
      lines(
        { type: "thread.started", thread_id: "t-1" },
        { type: "item.completed", item: { type: "agent_message", text: "looking" } },
        { type: "item.completed", item: { type: "agent_message", text: '{"pass":true,"note":null}' } },
        { type: "turn.completed", usage },
      ),
      form,
      null,
    );
    expect(done).toEqual({ session: "t-1", form: { pass: true }, usd: null, usage: { input: 600, cacheWrite: 0, cacheRead: 400, output: 30 } });
  });

  it("keeps the asked thread on a resume, which starts none", () => {
    const done = codexOutcomeOf(lines({ type: "item.completed", item: { type: "agent_message", text: '{"pass":false}' } }), form, "t-9");
    expect((done as { session: string }).session).toBe("t-9");
  });

  it("fails on a failed turn, no answer, or an answer that is not JSON", () => {
    const failed = codexOutcomeOf(lines({ type: "thread.started", thread_id: "t" }, { type: "turn.failed", error: { message: "usage limit" } }), form, null);
    expect((failed as LeanError).kind).toBe("failed");
    expect((failed as LeanError).why).toContain("usage limit");
    expect((codexOutcomeOf(lines({ type: "thread.started", thread_id: "t" }), form, null) as LeanError).kind).toBe("failed");
    const notJson = codexOutcomeOf(lines({ type: "thread.started", thread_id: "t" }, { type: "item.completed", item: { type: "agent_message", text: "hi" } }), form, null);
    expect((notJson as LeanError).why).toContain("not JSON");
  });
});
