import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const note = readFileSync(fileURLToPath(new URL("../../../docs/tea-parity-11.md", import.meta.url)), "utf8");
const readyLines = readFileSync(fileURLToPath(new URL("./ready.ts", import.meta.url)), "utf8").split("\n");

/** The note's merge-proof section: from its heading to the next "## " heading. */
const mergeSection = (): string => {
  const start = note.search(/^## 4\. Merge proof/m);
  expect(start, "the note has a '## 4. Merge proof' section").toBeGreaterThanOrEqual(0);
  const rest = note.slice(start + 1);
  const end = rest.search(/^## /m);
  return end < 0 ? rest : rest.slice(0, end);
};

/** The bullet whose text matches `about`, and the ready.ts lines its "Ours:" part cites. */
const citedOurs = (about: RegExp): { bullet: string; text: string } => {
  const bullet = mergeSection()
    .split("\n")
    .find((l) => l.trimStart().startsWith("- ") && about.test(l));
  expect(bullet, `a merge-proof bullet matching ${about}`).toBeDefined();
  const ours = bullet!.slice(bullet!.indexOf("Ours:"));
  expect(bullet!.includes("Ours:"), `the bullet cites çırak: ${bullet}`).toBe(true);
  const lines: Array<string> = [];
  for (const m of ours.matchAll(/`(?:ready\.ts)?:(\d+)(?:-(\d+))?`/g)) {
    const from = Number(m[1]);
    const to = m[2] ? Number(m[2]) : from;
    for (let n = from; n <= to; n++) lines.push(readyLines[n - 1] ?? "");
  }
  expect(lines.length, `the bullet cites lines of ready.ts: ${bullet}`).toBeGreaterThan(0);
  return { bullet: bullet!, text: lines.join("\n") };
};

describe("tea parity note, merge proof", () => {
  it("cites ready.ts lines that hold the head, tested-on-main and CI checks it names", () => {
    const head = citedOurs(/head that will land/i);
    expect(head.text, `head check not in the lines cited by: ${head.bullet}`).toContain("proof.head !== proof.sha");

    const tested = citedOurs(/tested on main/i);
    expect(tested.text, `tested/tip check not in the lines cited by: ${tested.bullet}`).toContain(
      "proof.tested !== proof.tip",
    );

    const ci = citedOurs(/green/i);
    expect(ci.text, `CI check not in the lines cited by: ${ci.bullet}`).toMatch(/proof\.ci === "Red"/);
  });
});
