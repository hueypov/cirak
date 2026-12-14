import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const raw = readFileSync(fileURLToPath(new URL("../briefs/plan.md", import.meta.url)), "utf8");

/** Every HTML comment in plan.md. */
const comments = [...raw.matchAll(/<!--[\s\S]*?-->/g)].map((m) => m[0]);

describe("plan.md's comment on leaving out stories and check.how", () => {
  it("cites the owner's 2026-12-14 decision and #53 where it leaves out stories and check.how", () => {
    const about = comments.filter((c) => /`stories`/.test(c) && /check\.how/.test(c));
    expect(about.length, "no comment in plan.md speaks of leaving out `stories` and `check.how`").toBeGreaterThan(0);
    for (const c of about) {
      expect(c).toMatch(/#53\b/);
      expect(c).toMatch(/2026-12-14/);
    }
  });
});
