import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("mutation.ts head", () => {
  it("starts with its doc comment, with no blank line above it", () => {
    const text = readFileSync(new URL("./mutation.ts", import.meta.url), "utf8");
    expect(text.startsWith("/**")).toBe(true);
  });
});
