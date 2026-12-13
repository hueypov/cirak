import { describe, expect, it } from "vitest";
import { claimOf, holds } from "./lock.ts";

describe("lease", () => {
  it("takes a free lane, renews its own, and refuses one another holds until it runs out", () => {
    const first = claimOf(null, "a", 0, 100, false);
    expect(first).toEqual({ lease: { holder: "a", until: 100, fence: 1 } });
    const lease = "lease" in first ? first.lease : null;
    expect(claimOf(lease, "a", 50, 100, false)).toEqual({ lease: { holder: "a", until: 150, fence: 1 } });
    expect(claimOf(lease, "b", 50, 100, false)).toEqual({ held: "a", until: 100 });
    expect(claimOf(lease, "b", 100, 100, false)).toEqual({ lease: { holder: "b", until: 200, fence: 2 } });
    expect(claimOf(lease, "b", 50, 100, true)).toEqual({ lease: { holder: "b", until: 150, fence: 2 } });
    expect(claimOf({ holder: null, until: 0, fence: 3 }, "c", 5, 100, false)).toEqual({ lease: { holder: "c", until: 105, fence: 4 } });
  });

  it("holds only under the same holder and fence, before it runs out", () => {
    const lease = { holder: "a", until: 100, fence: 2 };
    expect(holds(lease, "a", 2, 99)).toBe(true);
    expect(holds(lease, "a", 1, 99)).toBe(false);
    expect(holds(lease, "a", 2, 100)).toBe(false);
    expect(holds(lease, "b", 2, 99)).toBe(false);
  });
});
