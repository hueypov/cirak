import { Cause, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { failureLine } from "./failure.ts";

class Said extends Schema.TaggedError<Said>()("Said", { why: Schema.String }) {
  override get message() {
    return this.why;
  }
}
class Silent extends Schema.TaggedError<Silent>()("Silent", { code: Schema.Number }) {}

describe("the line cirak prints when a command fails", () => {
  it("is the message of a tagged error that has one", () => {
    expect(failureLine(Cause.fail(new Said({ why: "the lane moved" })))).toBe("cirak: the lane moved");
  });

  it("is never blank: a tagged error with no message prints the whole cause", () => {
    const line = failureLine(Cause.fail(new Silent({ code: 7 })));
    expect(line).not.toBe("cirak: ");
    expect(line).toContain("Silent");
  });

  it("prints the whole cause for a failure that is not a tagged error", () => {
    expect(failureLine(Cause.fail("plain"))).toContain("plain");
  });
});
