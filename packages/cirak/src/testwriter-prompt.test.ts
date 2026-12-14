import { describe, expect, it } from "vitest";
import { findingProperties, writerPrompt } from "./testwriter.ts";

const ask = {
  issue: "#3 T",
  plan: "p",
  base: "abc",
  on: "default" as const,
  properties: findingProperties(["x"]),
  decisions: [],
  api: "export const f = 1;",
  box: { includes: ["**/*.test.ts", "fixtures/**"], taken: [] },
  testCommand: ["pnpm", "vitest", "run"],
  redo: null,
};

describe("writerPrompt slots", () => {
  it("fences the interface as ts and the properties as json", () => {
    const text = writerPrompt(ask);
    expect(text).toContain("# Names the plan fixed\n\n```ts\nexport const f = 1;\n```");
    expect(text).toContain("# Properties\n\n```json\n");
  });

  it("lists each include as a path, and None. for nothing taken", () => {
    const text = writerPrompt(ask);
    expect(text).toContain("Only new files that match one of these:\n\n- `**/*.test.ts`\n- `fixtures/**`");
    expect(text).toContain("These exist already, so they are never written:\n\nNone.");
  });

  it("says None. for jobs and decisions", () => {
    const text = writerPrompt(ask);
    expect(text).toContain("Each job, with the real values it names:\n\nNone.");
    expect(text).toContain("# What a person decided\n\nNone.");
  });

  it("says the base is the default branch when tests come first", () => {
    const text = writerPrompt(ask);
    expect(text).toContain("abc is the default branch. A test that imports a name the build will add cannot load before the build");
    expect(text).not.toContain("abc is the lane's head.");
  });

  it("says the base is the lane's head for a review's findings", () => {
    const text = writerPrompt({ ...ask, on: "head" });
    expect(text).toContain("abc is the lane's head.");
    expect(text).not.toContain("abc is the default branch.");
  });

  it("gives a redo's note and each file's last text, fenced as ts", () => {
    const text = writerPrompt({ ...ask, redo: { note: "Do it again", files: [{ path: "a.test.ts", text: "it()" }] } });
    expect(text).toContain("# Files to write again\n\nDo it again\n\n`a.test.ts`\n```ts\nit()\n```");
  });

  it("names the repo's test command and the owner's decisions", () => {
    const text = writerPrompt({ ...ask, decisions: [{ id: "q1", ask: "Who uses it?", answer: "Cooks" }] });
    expect(text).toContain("runs each with `pnpm vitest run` after you");
    expect(text).toContain("q1: Who uses it?\n  answer: Cooks");
  });
});
