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

/** Every `run:` value in a workflow, block scalars included, with comments and {{slots}} dropped. */
const runText = (text: string): string => {
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(-\s+)?run:\s*(.*)$/.exec(lines[i]!);
    if (m === null) continue;
    const keyCol = m[1]!.length + (m[2] === undefined ? 0 : m[2].length);
    out.push(m[3]!);
    if (/^[|>]/.test(m[3]!.trim())) {
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j]!;
        if (line.trim() !== "" && indentOf(line) <= keyCol) break;
        out.push(line);
      }
    }
  }
  return out
    .filter((line) => !/^\s*#/.test(line))
    .join("\n")
    .replace(/\{\{[^}]*\}\}/g, "");
};

const callsPnpm = (run: string): boolean => /(^|[\s;&|(`])pnpm\s/m.test(run);

describe("setup-cirak on a repo with another package manager", () => {
  it("writes mutation and publish workflows that run with the repo's own package manager, not a hard-coded pnpm", () => {
    const templates = ["check.yaml", "text-rules.yaml", "mutation.yaml", "publish.yaml"];
    const hardCoded = templates.filter((name) => callsPnpm(runText(read(`workflows/${name}`))));

    // Either no template's run steps call pnpm themselves (each package-manager command is a slot), or the skill's
    // step tells the agent to change the pnpm commands in the run steps too, not only the setup step and cache.
    const section = workflowsSection();
    const skillSwapsCommands =
      /\bpnpm\b`?[^.\n]{0,40}\b(command|commands|call|calls|invocation|invocations|run steps?|run lines?)\b/i.test(section) ||
      /\b(every|each|all)\b[^.\n]{0,40}\bpnpm\b/i.test(section);

    expect(
      hardCoded.length === 0 || skillSwapsCommands,
      `templates whose run steps call pnpm directly while the skill only swaps the setup step and cache: ${hardCoded.join(", ")}`,
    ).toBe(true);
  });
});
