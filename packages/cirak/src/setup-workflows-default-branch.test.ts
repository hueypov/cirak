import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const skill = fileURLToPath(new URL("../../../skills/setup-cirak/", import.meta.url));
const read = (rel: string): string => readFileSync(join(skill, rel), "utf8");

/** The text of section 4b (Workflows) of setup-cirak's SKILL.md. */
const workflowsSection = (): string => {
  const text = read("SKILL.md");
  const start = text.search(/^## 4b\b/m);
  expect(start, "SKILL.md has a section 4b").toBeGreaterThanOrEqual(0);
  const rest = text.slice(start + 1);
  const end = rest.search(/^## /m);
  return end === -1 ? rest : rest.slice(0, end);
};

/** The push trigger's branches pin the literal name main. */
const pinsMain = (text: string): boolean =>
  /branches:\s*\[\s*["']?main["']?\s*\]/.test(text) || /branches:\s*\n(\s*-\s*["']?\S+["']?\s*\n)*\s*-\s*["']?main["']?\s*$/m.test(text);

describe("setup-cirak's check and text-rules workflows", () => {
  it("run on pushes to the repo's own default branch, whatever it is called", () => {
    const pinned = ["check.yaml", "text-rules.yaml"].filter((name) => pinsMain(read(`workflows/${name}`)));

    // Either the templates no longer pin main (a slot, or no branch filter), or the skill's step tells the agent to
    // put the repo's default branch in place of main.
    const sentences = workflowsSection().split(/(?<=\.)\s+/);
    const skillSetsBranch = sentences.some((s) => /default branch/i.test(s) && /\b(main|branches)\b/.test(s));

    expect(
      pinned.length === 0 || skillSetsBranch,
      `templates that push-trigger only on main, with nothing in the skill to change it: ${pinned.join(", ")}`,
    ).toBe(true);
  });
});
