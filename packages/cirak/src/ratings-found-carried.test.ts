import { describe, expect, it } from "vitest";
import type { Event } from "./lane.ts";
import { foundOf } from "./ratings.ts";
import { ruleOf } from "./rubric.ts";

// A carried review keeps the original's rating identity: the original's advice is counted once, the copy not again.

const A = "[tests-prove-it] src/lock.ts:20 — the test could assert the exact message — shows: read it — wants: the whole message";

describe("foundOf and carried reviews", () => {
  it("counts the original review's advice once and not its carried copy", () => {
    const events = [
      { _tag: "ReviewPassed", sha: "a".repeat(40), advice: [A] },
      { _tag: "ReviewPassed", sha: "b".repeat(40), advice: [A], carried: "a".repeat(40) },
    ] as unknown as ReadonlyArray<Event>;
    const rule = ruleOf(A);
    expect(rule).not.toBeNull();
    expect(foundOf(58, events)).toEqual([{ key: "58/1/1", rule }]);
  });
});
