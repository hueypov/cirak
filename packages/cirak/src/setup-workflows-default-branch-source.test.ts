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

describe("setup-cirak's default branch for the workflows", () => {
  it("is found even when origin/HEAD is missing or stale, or the skill says what to do when it cannot be read", () => {
    const section = workflowsSection();
    // The text that tells the agent how to find the default branch: every paragraph or bullet that names it.
    const parts = section.split(/\n(?=\s*-\s)|\n\s*\n/).filter((p) => /default branch/i.test(p));
    const text = parts.join("\n");

    // A source that asks GitHub (or the remote) itself, not the local origin/HEAD ref alone.
    const remoteSource =
      /defaultBranchRef|default_branch|ls-remote\s+--symref|remote\s+set-head|remote\s+show|gh\s+repo\s+view|gh\s+api|defaultBranch/.test(
        text,
      );
    // Or a plain instruction for when it cannot be read: ask the owner, rather than leaving main.
    const sayWhenUnread = /\b(cannot|can't|can not|fails?|missing|no remote|unreadable)\b[^.]*\bask\b|\bask\b[^.]*\b(cannot|can't|can not|fails?|missing|no remote)\b/i.test(
      text,
    );

    expect(
      remoteSource || sayWhenUnread,
      `the skill reads the default branch from local origin/HEAD only, and says nothing for when that is missing or stale:\n${text}`,
    ).toBe(true);
  });
});
