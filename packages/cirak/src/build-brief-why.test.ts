import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const raw = readFileSync(fileURLToPath(new URL("../briefs/build.md", import.meta.url)), "utf8");

/** The `<!-- why: … -->` comment that sits right before the first line matching `line` (only blank lines between). */
const whyBefore = (line: RegExp): string => {
  const lines = raw.split("\n");
  const at = lines.findIndex((l) => line.test(l) && !l.trim().startsWith("<!--"));
  expect(at, `no line in build.md matches ${line}`).toBeGreaterThan(-1);
  let i = at - 1;
  while (i >= 0 && lines[i]!.trim() === "") i--;
  const end = i;
  while (i >= 0 && !lines[i]!.includes("<!--")) i--;
  expect(i, "no comment right before the line").toBeGreaterThan(-1);
  const comment = lines.slice(i, end + 1).join("\n");
  expect(comment).toMatch(/<!--[\s\S]*-->/);
  return comment;
};

describe("build.md's comment on a test that cannot run", () => {
  it("explains why a test that cannot run goes in deviations, not that the builder records Stuck", () => {
    const comment = whyBefore(/cannot run in here/);
    // The line it explains still sends the test to deviations, in place of tea's `left`.
    expect(raw).toMatch(/cannot run in here[^\n]*goes in deviations/);
    // The reason must be the real one: the report has no `left`, so it goes in deviations.
    expect(comment).toMatch(/`left`/);
    expect(comment).toMatch(/deviations/);
    expect(comment).not.toMatch(/records Stuck instead/);
  });
});
