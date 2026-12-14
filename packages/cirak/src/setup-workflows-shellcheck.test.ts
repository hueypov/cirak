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

interface RunBlock {
  readonly line: number;
  readonly script: string;
  readonly shell: string | null;
}

/** Every `run:` in a workflow, with its script and the step's `shell:` if it sets one. */
const runBlocks = (text: string): RunBlock[] => {
  const lines = text.split("\n");
  const out: RunBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(-\s+)?run:\s*(.*)$/.exec(lines[i]!);
    if (m === null) continue;
    const keyCol = m[1]!.length + (m[2] === undefined ? 0 : m[2].length);
    const script: string[] = [];
    if (/^[|>]/.test(m[3]!.trim())) {
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j]!;
        if (line.trim() !== "" && indentOf(line) <= keyCol) break;
        script.push(line);
      }
    } else {
      script.push(m[3]!);
    }
    // The step's own lines: up to its dash, and on until a line less indented than its keys.
    let start = i;
    if (m[2] === undefined) {
      for (let j = i - 1; j >= 0; j--) {
        const line = lines[j]!;
        if (line.trim() === "") continue;
        if (indentOf(line) < keyCol && !/^\s*-\s/.test(line)) break;
        start = j;
        if (/^\s*-\s/.test(line) && indentOf(line) < keyCol) break;
      }
    }
    let end = i + 1;
    while (end < lines.length && (lines[end]!.trim() === "" || indentOf(lines[end]!) >= keyCol)) end++;
    const step = lines.slice(start, end).join("\n");
    const shell = /^\s*(?:-\s+)?shell:\s*(.+)$/m.exec(step);
    out.push({ line: i + 1, script: script.join("\n"), shell: shell === null ? null : shell[1]!.trim() });
  }
  return out;
};

/** The single-quoted spans of a shell script, as a simple shell lexer reads them. */
const singleQuoted = (script: string): string[] => {
  const spans: string[] = [];
  let i = 0;
  let inDouble = false;
  while (i < script.length) {
    const c = script[i]!;
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (inDouble) {
      if (c === '"') inDouble = false;
      i++;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      i++;
      continue;
    }
    if (c === "#" && (i === 0 || /\s/.test(script[i - 1]!))) {
      const nl = script.indexOf("\n", i);
      i = nl === -1 ? script.length : nl;
      continue;
    }
    if (c === "'") {
      const close = script.indexOf("'", i + 1);
      const stop = close === -1 ? script.length : close;
      spans.push(script.slice(i + 1, stop));
      i = stop + 1;
      continue;
    }
    i++;
  }
  return spans;
};

/** What shellcheck's SC2016 flags: an expansion or a backtick inside single quotes. */
const sc2016 = (span: string): boolean => /\$[{(A-Za-z_]|`/.test(span);

describe("setup-cirak's workflow templates under actionlint", () => {
  it("have no single-quoted shell string that shellcheck's SC2016 would report, unless the step or the skill's lint allows it", () => {
    const section = workflowsSection();
    // The skill may describe the lint so it passes: shellcheck off, or SC2016 ignored.
    const lintAllows = /-shellcheck=(?:\s|`|""|''|$)/m.test(section) || /SC2016/.test(section);

    const templates = ["check.yaml", "text-rules.yaml", "mutation.yaml", "publish.yaml"];
    const flagged: string[] = [];
    for (const name of templates) {
      for (const block of runBlocks(read(`workflows/${name}`))) {
        // A step that runs its script with another shell than bash/sh is not passed to shellcheck.
        if (block.shell !== null && !/^(bash|sh)\b/.test(block.shell)) continue;
        // A disable directive for SC2016 in the script quiets it.
        if (/shellcheck\s+disable=[^\n]*SC2016/.test(block.script)) continue;
        // actionlint replaces ${{ }} expressions before shellcheck; {{slots}} are filled by the skill.
        const script = block.script.replace(/\$\{\{[^}]*\}\}/g, "x").replace(/\{\{[^}]*\}\}/g, "x");
        if (singleQuoted(script).some(sc2016)) flagged.push(`${name}:${block.line}`);
      }
    }

    expect(
      flagged.length === 0 || lintAllows,
      `run steps with $-expressions inside single quotes (shellcheck SC2016), with actionlint run as normal: ${flagged.join(", ")}`,
    ).toBe(true);
  });
});
