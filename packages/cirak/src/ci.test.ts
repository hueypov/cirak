import { describe, expect, it } from "vitest";
import { type CheckRun, ciOf } from "./ci.ts";

const run = (id: number, name: string, status: string, conclusion: string | null = null): CheckRun => ({
  id,
  name,
  status,
  conclusion,
  app: "github-actions",
});

describe("ciOf", () => {
  it("has no CI with no check runs", () => {
    expect(ciOf([])).toEqual({ _tag: "None" });
  });

  it("is green when every job passed or was skipped", () => {
    expect(ciOf([run(1, "test", "completed", "success"), run(2, "deploy", "completed", "skipped")])).toEqual({ _tag: "Green" });
  });

  it("waits on jobs still running", () => {
    expect(ciOf([run(1, "test", "completed", "success"), run(2, "e2e", "in_progress")])).toEqual({ _tag: "Pending", names: ["e2e"] });
  });

  it("is red on a failed job, even while others run, so a fix starts early", () => {
    const ci = ciOf([run(1, "test", "completed", "failure"), run(2, "e2e", "queued")]);
    expect(ci).toMatchObject({ _tag: "Red", failed: [{ name: "test" }] });
  });

  it("reads a re-run, not the run it replaced", () => {
    expect(ciOf([run(1, "test", "completed", "failure"), run(5, "test", "completed", "success")])).toEqual({ _tag: "Green" });
    expect(ciOf([run(5, "test", "completed", "success"), run(1, "test", "completed", "timed_out")])).toEqual({ _tag: "Green" });
  });
});
