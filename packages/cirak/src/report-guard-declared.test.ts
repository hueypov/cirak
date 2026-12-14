import { describe, expect, it } from "vitest";
import { reportOf } from "./report.ts";
import { silentTestChanges } from "./tests.ts";

// The exam guard (work.ts built/fixed) passes a changed test file only when a deviation names it. Only what the builder
// wrote under `deviations` declares a test change: a path that shows up in `left`, `disputed` or `gaps` does not.
const guarded = (fields: Record<string, ReadonlyArray<string>>, changed: ReadonlyArray<string>) => {
  const read = reportOf(JSON.stringify({ summary: "did it", deviations: [], ...fields }));
  if (!("report" in read)) throw new Error(read.refused);
  return silentTestChanges(changed, read.report.deviations);
};

describe("the exam guard and a report's left, disputed and gaps lines", () => {
  it("does not count a test file named only in left, disputed or gaps as a declared change", () => {
    const changed = ["src/a.test.ts"];
    expect(guarded({ left: ["pnpm vitest run src/a.test.ts: EADDRINUSE"] }, changed)).toEqual(changed);
    expect(guarded({ disputed: ["finding 1 does not hold: src/a.test.ts passes before the fix"] }, changed)).toEqual(changed);
    expect(guarded({ gaps: ["the plan did not say whether src/a.test.ts covers the port"] }, changed)).toEqual(changed);
    // A deviation that names the file still declares it.
    expect(guarded({ deviations: ["changed src/a.test.ts: its fixture was wrong"] }, changed)).toEqual([]);
  });
});
