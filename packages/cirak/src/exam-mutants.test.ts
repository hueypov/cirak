import { describe, expect, it } from "vitest";
import { examPrompt } from "./exam.ts";

describe("examPrompt, as the mutants found it", () => {
  it("gives a redo each file's last version on the default branch", () => {
    const text = examPrompt({
      issue: "#3",
      changes: [{ path: "a.yml", change: "c1", why: "w1" }],
      redo: { note: "Again", files: [{ path: "a.yml", text: "x: 1" }] },
    });
    expect(text).toContain("Your folder is the default branch. Your last version of each file, to write again on it as it is now:\n\n`a.yml`\n```\nx: 1\n```");
  });
});
