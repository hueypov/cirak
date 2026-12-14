import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dir = fileURLToPath(new URL("../../../skills/setup-cirak/workflows/", import.meta.url));
const read = (name: string): string => readFileSync(`${dir}${name}`, "utf8");

/** The lines of the top-level `on:` block, or the inline value after `on:`. */
const onBlock = (text: string): string => {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^["']?on["']?\s*:/.test(l));
  expect(start, "the workflow has a top-level on:").toBeGreaterThanOrEqual(0);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^\S/.test(l) && !/^#/.test(l));
  return [lines[start]!, ...(end < 0 ? rest : rest.slice(0, end))].join("\n");
};

const contentsRead = /^permissions:\s*(\n\s+[\w-]+:\s*\S+\s*)*\n\s+contents:\s*read\b|^permissions:\s*\{[^}]*contents:\s*read\b/m;

describe("setup-cirak workflow templates", () => {
  it("pin every action by sha, read contents only, keep no credentials, group runs, and run check and text-rules on PRs and pushes to main", () => {
    const names = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
    for (const want of ["check.yaml", "text-rules.yaml", "mutation.yaml", "publish.yaml"]) expect(names).toContain(want);

    for (const name of names) {
      const text = read(name);
      expect(text, `${name}: permissions contents: read`).toMatch(contentsRead);
      expect(text, `${name}: a concurrency group`).toMatch(/^concurrency:\s*(\n\s+group:|\{[^}]*group:)|^concurrency:\s*\S+/m);

      const uses = [...text.matchAll(/^\s*-?\s*uses:\s*["']?([^\s"'#]+)/gm)].map((m) => m[1]!);
      for (const u of uses) {
        if (u.startsWith("./")) continue;
        expect(u, `${name}: ${u} is pinned to a full sha`).toMatch(/^[^@\s]+@[0-9a-f]{40}$/);
      }

      const checkouts = uses.filter((u) => u.startsWith("actions/checkout@")).length;
      const noCreds = [...text.matchAll(/persist-credentials:\s*["']?false\b/g)].length;
      expect(noCreds, `${name}: every checkout sets persist-credentials: false`).toBeGreaterThanOrEqual(checkouts);
    }

    for (const name of ["check.yaml", "text-rules.yaml"]) {
      const on = onBlock(read(name));
      expect(on, `${name}: runs on pull_request`).toMatch(/\bpull_request\b/);
      expect(on, `${name}: runs on push to main`).toMatch(/\bpush\s*:[\s\S]*?branches\s*:[\s\S]*?\bmain\b/);
    }
  });

  it("runs mutation on pull requests only and never breaks on a score", () => {
    const text = read("mutation.yaml");
    const on = onBlock(text);
    expect(on).toMatch(/\bpull_request\b/);
    expect(on).not.toMatch(/\bpush\b/);
    expect(on).not.toMatch(/\bschedule\b|\bworkflow_run\b/);
    expect(text).not.toMatch(/thresholds\.break|["']?\bbreak["']?\s*[:=]|--break/i);
  });
});
