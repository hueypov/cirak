import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const path = fileURLToPath(new URL("../../../skills/setup-cirak/workflows/mutation.yaml", import.meta.url));

/** Lines that pass a mutate range to Stryker's CLI as a flag (`--mutate` or `-m`). */
const mutateFlagLines = (text: string): ReadonlyArray<string> =>
  text.split("\n").filter((line) => !/^\s*#/.test(line) && /(^|\s|\()["']?(--mutate|-m)["']?(\s|=|$)/.test(line));

describe("setup-cirak's mutation template", () => {
  it("hands Stryker every changed range and has Stryker present, or says in the summary that it could not run", () => {
    const text = readFileSync(path, "utf8");

    // Stryker's CLI keeps only the last of a repeated --mutate/-m flag, so building one flag per range in a loop
    // (args+=(--mutate "$range"), or a for/while loop that adds the flag) loses every range but the last.
    for (const line of mutateFlagLines(text)) {
      expect(line, "a mutate flag added once per range keeps only the last range").not.toMatch(/\+=/);
      expect(line, "a mutate flag added inside a loop keeps only the last range").not.toMatch(/\b(while|for)\b[\s\S]*\bdo\b/);
    }

    // Stryker must be there when its step runs: the template adds @stryker-mutator/core itself (the repo's own install
    // does not bring it), or the summary says plainly that Stryker could not run.
    const installs = /\b(npm|pnpm|yarn|npx|bun)\b[^\n]*\b(add|i|install|dlx|exec|-p|--package|-y|--yes)\b[\s\S]{0,300}?@stryker-mutator\/core/.test(
      text,
    );
    const saysMissing = /stryker[^\n]{0,80}\b(is not installed|not installed|is missing|could not run|cannot run|did not run)\b/i.test(text);
    expect(installs || saysMissing, "the template installs @stryker-mutator/core, or its summary says Stryker could not run").toBe(true);

    // `npx --no-install stryker` with nothing that installs Stryker always fails, and every step continues on error.
    if (/npx\s+--no-install\s+stryker/.test(text)) expect(installs, "npx --no-install stryker needs a step that installs Stryker").toBe(true);
  });
});
