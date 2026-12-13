import { describe, expect, it } from "vitest";
import { logDirOf, spendOfLog } from "./logs.ts";

const url = "https://github.com/o/r/issues/3";
const user = (text: string) => JSON.stringify({ type: "user", message: { content: [{ type: "text", text }] } });
const call = (id: string, usage: object) =>
  JSON.stringify({ type: "assistant", message: { id, model: "claude-opus-5-5", usage } });
const usage = { input_tokens: 10, output_tokens: 1000, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 50_000, cache_creation: { ephemeral_1h_input_tokens: 50_000, ephemeral_5m_input_tokens: 0 } };

describe("spendOfLog", () => {
  it("prices a build child's session, counting each call once", () => {
    const log = [user(`You are one step of çırak's lane for ${url}\n\nStep: BUILD. Your copy`), call("m1", usage), call("m1", usage), call("m2", usage)].join("\n");
    const spend = spendOfLog(log, url, "s1");
    expect(spend).toMatchObject({ step: "Build", model: "claude-opus-5-5", session: "s1", cacheWrite: 100_000, cacheRead: 200_000, output: 2000 });
    // 2 calls × (10×$4 + 1000×$20 + 50K×$8 + 100K×$0.2) per million
    expect(spend?.usd).toBeCloseTo((2 * (10 * 4 + 1000 * 20 + 50_000 * 8 + 100_000 * 0.2)) / 1e6, 6);
  });

  it("ignores other lanes, other steps, and cut-off lines", () => {
    expect(spendOfLog(user(`çırak's lane for ${url}0\n\nStep: BUILD.`), url, "s")).toBeNull();
    expect(spendOfLog(user("just a chat"), url, "s")).toBeNull();
    expect(spendOfLog(`${user(`çırak's lane for ${url}\n\nStep: FIX, round 1`)}\n{"type":"assist`, url, "s")).toMatchObject({ step: "Fix", usd: null });
  });
});

describe("logDirOf", () => {
  it("names the folder the way Claude Code does", () => {
    expect(logDirOf("/Users/huey/Documents/projects/IngredientScanner", "/h")).toBe("/h/projects/-Users-huey-Documents-projects-IngredientScanner");
  });
});
