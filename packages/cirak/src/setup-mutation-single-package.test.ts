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

const indentOf = (line: string): number => /^\s*/.exec(line)![0].length;

/** The workflow step (from its `- ` line to the next step at the same indent) holding the given line. */
const stepAround = (lines: ReadonlyArray<string>, at: number): string => {
  let start = at;
  while (start > 0 && !/^\s*- /.test(lines[start]!)) start--;
  const indent = indentOf(lines[start]!);
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end]!;
    if (line.trim() !== "" && !/^\s*#/.test(line) && indentOf(line) <= indent) break;
    end++;
  }
  return lines.slice(start, end).join("\n");
};

describe("setup-cirak's mutation template on a single-package pnpm repo", () => {
  it("installs Stryker without pnpm's workspace-root flag, which pnpm refuses outside a workspace", () => {
    const lines = read("workflows/mutation.yaml").split("\n");
    const at = lines.findIndex((line) => !/^\s*#/.test(line) && /@stryker-mutator\/core/.test(line));

    if (at === -1) {
      // Stryker's install moved to a slot: the skill must say what to fill for a repo that is not a pnpm workspace.
      expect(workflowsSection()).toMatch(/pnpm-workspace|single[- ]package|not a (pnpm )?workspace|outside a workspace/i);
      return;
    }

    const step = stepAround(lines, at)
      .split("\n")
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
    const workspaceRoot = /(^|\s)(-[a-zA-Z]*w[a-zA-Z]*|--workspace-root)(?=\s|$)/m.test(step);
    const guarded = /pnpm-workspace\.ya?ml/.test(step);

    expect(
      !workspaceRoot || guarded,
      "the add-Stryker step passes -w/--workspace-root unconditionally; pnpm throws outside a workspace and Stryker never runs",
    ).toBe(true);
  });
});
