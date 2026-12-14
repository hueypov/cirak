import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const raw = readFileSync(fileURLToPath(new URL("../briefs/plan.md", import.meta.url)), "utf8");

/** Every HTML comment in plan.md. */
const comments = [...raw.matchAll(/<!--[\s\S]*?-->/g)].map((m) => m[0]);

describe("plan.md's comments that leave out stories or check.how", () => {
  it("every comment that speaks of stories or check.how cites the owner's 2026-12-14 decision and #53", () => {
    const about = comments.filter((c) => /\bstor(?:y|ies)\b/i.test(c) || /check\.how/.test(c));
    expect(about.length, "no comment in plan.md speaks of stories or check.how").toBeGreaterThan(0);
    const missing = about.filter((c) => !/#53\b/.test(c) || !/2026-12-14/.test(c));
    expect(missing, "these comments explain leaving out stories or check.how without citing the 2026-12-14 decision and #53").toEqual([]);
  });
});
