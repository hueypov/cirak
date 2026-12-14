import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { readyToMerge } from "./ready.ts";

const note = readFileSync(fileURLToPath(new URL("../../../docs/tea-parity-11.md", import.meta.url)), "utf8");
const readyLines = readFileSync(fileURLToPath(new URL("./ready.ts", import.meta.url)), "utf8").split("\n");
const srcDir = fileURLToPath(new URL(".", import.meta.url));

const mergeSection = (): string => {
  const start = note.search(/^## 4\. Merge proof/m);
  expect(start, "the note has a '## 4. Merge proof' section").toBeGreaterThanOrEqual(0);
  const rest = note.slice(start + 1);
  const end = rest.search(/^## /m);
  return end < 0 ? rest : rest.slice(0, end);
};

const noCi = /\bno CI\b|\bwithout CI\b|\bno (required )?checks\b|CI is absent|absent CI/i;

const sha = "a".repeat(40);
const proof = {
  pr: 7,
  sha,
  criteria: criteriaOf(["one", "two"]),
  judged: [
    { id: "c1", version: 1 },
    { id: "c2", version: 1 },
  ],
  head: sha,
  ci: "None" as const,
  tested: "m",
  tip: "m",
};

describe("tea parity note, kept true about CI", () => {
  it("cites ready.ts lines holding the red check for green CI, and once no CI is refused, quotes an existing no-CI test", () => {
    const merge = mergeSection();

    const green = merge.split("\n").find((l) => l.trimStart().startsWith("- ") && /green/i.test(l) && l.includes("Ours:"));
    expect(green, "a merge-proof bullet on green checks that cites çırak").toBeDefined();
    const ours = green!.slice(green!.indexOf("Ours:"));
    const cited: Array<string> = [];
    for (const m of ours.matchAll(/`(?:ready\.ts)?:(\d+)(?:-(\d+))?`/g)) {
      const from = Number(m[1]);
      const to = m[2] ? Number(m[2]) : from;
      for (let n = from; n <= to; n++) cited.push(readyLines[n - 1] ?? "");
    }
    expect(cited.join("\n"), `CI check not in the lines cited by: ${green}`).toMatch(/proof\.ci === "Red"/);

    if ("not" in readyToMerge(proof)) {
      const titles = [...merge.matchAll(/"([^"]+)"/g)].map((m) => m[1]!).filter((t) => noCi.test(t));
      expect(titles.length, "the merge-proof section quotes a no-CI test title").toBeGreaterThan(0);
      const tests = readdirSync(srcDir)
        .filter((f) => f.endsWith(".test.ts") && f !== "tea-parity-no-ci-closed.test.ts")
        .map((f) => readFileSync(`${srcDir}/${f}`, "utf8"));
      const declared = (t: string): boolean =>
        tests.some((text) => text.includes(`it("${t}"`) || text.includes(`test("${t}"`) || text.includes(`it('${t}'`) || text.includes(`it(\`${t}\``));
      expect(titles.some(declared), `a quoted no-CI test exists in packages/cirak/src: ${titles.join(" | ")}`).toBe(true);
    }
  });
});
