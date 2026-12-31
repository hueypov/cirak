import { describe, expect, it } from "vitest";
import { commentOf } from "./work.ts";

const closed = { _tag: "Closed", reason: "closed by the owner: split into #47" } as const;

describe("closing a lane, on the issue", () => {
  it("says why, and that the issue is closed as not planned", () => {
    const text = commentOf({ _tag: "ClosedByOwner", why: "split into #47" }, closed);
    expect(text).toContain("Closed by the owner: split into #47");
    expect(text).toContain("closed as not planned");
    expect(text).not.toContain("Needs you");
    // Reopening does not start a new lane on that machine.
    expect(text).toContain("stays closed for good on the machine it ran on");
    expect(text).not.toContain("start again");
  });

  it("says the issue stays open when the owner keeps it", () => {
    const text = commentOf({ _tag: "ClosedByOwner", why: "wrong approach", keepIssue: true }, closed);
    expect(text).toContain("The issue stays open");
    expect(text).not.toContain("not planned");
  });
});
