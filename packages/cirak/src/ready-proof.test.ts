import { describe, expect, it } from "vitest";
import { criteriaOf } from "./criteria.ts";
import { readyToMerge } from "./ready.ts";

const sha = "d".repeat(40);
const criteria = criteriaOf(["first line", "second line", "third line"]);
const ids = criteria.map((c) => c.id);
const allPassed = criteria.map((c) => ({ id: c.id, version: c.version }));
const base = { pr: 42, sha, criteria, judged: allPassed, head: sha, ci: "Green" as const, tested: "t", tip: "t", goesInto: "main", base: "main" };

describe("readyToMerge proof", () => {
  it("refuses and names the criterion that has no passing review at its current version", () => {
    const missing = ids[1]!;
    const answer = readyToMerge({ ...base, judged: allPassed.filter((j) => j.id !== missing) });
    expect(answer).not.toHaveProperty("ready");
    expect(answer).toHaveProperty("not");
    const not = (answer as { not: ReadonlyArray<string> }).not;
    expect(not.some((n) => n.includes(missing))).toBe(true);
    expect(not.some((n) => n.includes(ids[0]!) || n.includes(ids[2]!))).toBe(false);

    const stale = readyToMerge({ ...base, criteria: criteria.map((c) => (c.id === missing ? { ...c, version: c.version + 1 } : c)) });
    expect(stale).not.toHaveProperty("ready");
    expect((stale as { not: ReadonlyArray<string> }).not.some((n) => n.includes(missing))).toBe(true);
  });

  it("gives a ReadyToMerge whose pr and sha match the proof when every criterion passed and every rule holds", () => {
    const answer = readyToMerge(base);
    expect(answer).not.toHaveProperty("not");
    expect(answer).toHaveProperty("ready");
    const ready = (answer as { ready: { pr: number; sha: string } }).ready;
    expect(ready.pr).toBe(42);
    expect(ready.sha).toBe(sha);
  });
});
