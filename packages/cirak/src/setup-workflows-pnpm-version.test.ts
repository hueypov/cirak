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

/** The `version:` values given to each pnpm/action-setup step in a workflow. */
const pnpmSetupVersions = (text: string): string[] => {
  const lines = text.split("\n");
  const found: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(-\s+)?uses:\s*pnpm\/action-setup@/.exec(lines[i]!);
    if (m === null) continue;
    // The step's own keys sit deeper than the step's dash.
    const dashCol = m[1]!.length;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]!;
      if (line.trim() === "" || /^\s*#/.test(line)) continue;
      if (indentOf(line) <= dashCol) break;
      const v = /^\s*version:\s*(.*)$/.exec(line);
      if (v !== null) found.push(v[1]!.trim());
    }
  }
  return found;
};

describe("setup-cirak on a pnpm repo whose package.json pins packageManager", () => {
  it("writes workflows whose pnpm setup step does not clash with package.json's packageManager", () => {
    const templates = ["check.yaml", "text-rules.yaml", "mutation.yaml", "publish.yaml"];
    const withVersion = templates.filter((name) => pnpmSetupVersions(read(`workflows/${name}`)).length > 0);

    // pnpm/action-setup v4 throws "Multiple versions of pnpm specified" when its `version` input and package.json's
    // `packageManager` differ. So either no template passes `version`, or step 4b tells the agent what to do with it
    // when the repo sets `packageManager` (a paragraph naming pnpm or its setup action, `packageManager` and `version`).
    const paragraphs = workflowsSection().split(/\n\s*\n/);
    const skillHandlesIt = paragraphs.some(
      (p) => /packageManager/.test(p) && /\bversion\b/.test(p) && /\bpnpm\b|action-setup/.test(p),
    );

    expect(
      withVersion.length === 0 || skillHandlesIt,
      `templates that pass version to pnpm/action-setup while step 4b says nothing about packageManager for pnpm: ${withVersion.join(", ")}`,
    ).toBe(true);
  });
});
