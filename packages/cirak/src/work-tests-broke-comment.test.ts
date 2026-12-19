import { describe, expect, it } from "vitest";
import type { Event, Lane } from "./lane.ts";
import { commentOf } from "./work.ts";

// Review round 1 of #64, finding 5: the failure that uses up the try reports the park, not a send-back.
describe("the comment on a writer's broken tests", () => {
  const event = { _tag: "TestsBroke", sha: "a".repeat(40), files: ["src/x.test.ts"], output: "ReferenceError: Cannot access 'posted' before initialization" } as Event;

  it("says the tests go back to the writer when the lane stays at the writer's step", () => {
    const text = commentOf(event, { _tag: "Tests", tries: 1 } as unknown as Lane);
    expect(text).toContain("back to the writer");
    expect(text).not.toContain("parked");
    expect(text).toContain("Cannot access 'posted'");
  });

  it("says the lane parked, and not that the tests go back, when the try is used up", () => {
    const text = commentOf(event, { _tag: "Parked", from: { _tag: "Tests" }, reason: "x" } as unknown as Lane);
    expect(text).toContain("so the lane parked");
    expect(text).not.toContain("back to the writer");
    expect(text).toContain("Cannot access 'posted'");
  });
});
