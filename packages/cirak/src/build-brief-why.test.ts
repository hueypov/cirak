import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const raw = readFileSync(fileURLToPath(new URL("../briefs/build.md", import.meta.url)), "utf8");

describe("build.md on a test that cannot run", () => {
  it("sends a test that cannot run under `left`, as tea does, now that çırak's report has `left`", () => {
    expect(raw).toMatch(/cannot run in here[^\n]*goes under `left`/);
    // The form names `left`, so the builder knows where it goes.
    expect(raw).toMatch(/^- `left`: /m);
  });
});
