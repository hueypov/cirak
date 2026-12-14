import { describe, expect, it } from "vitest";
import { examPrompt } from "./exam.ts";

const ask = {
  issue: "#3",
  changes: [
    { path: "eslint.config.js", change: "c1", why: "w1" },
    { path: "b.yml", change: "c2", why: "w2" },
  ],
  redo: null,
};

describe("examPrompt slots", () => {
  it("lists each change on its own line, with its path and why", () => {
    expect(examPrompt(ask)).toContain("- `eslint.config.js`: c1 (why: w1)\n- `b.yml`: c2 (why: w2)");
  });

  it("says None. for nothing sent back, and the folder is the default branch, on a first try", () => {
    const text = examPrompt(ask);
    expect(text).toContain("# What it was sent back for\n\nNone.");
    expect(text).toContain("Your folder is the default branch; the files as they are now are there to read. A file that does not exist yet is new.");
  });
});
