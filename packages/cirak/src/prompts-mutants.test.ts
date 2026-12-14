import { describe, expect, it } from "vitest";

// prompts.ts is imported inside each test, not at the top, so its module-level code runs within a test.
describe("briefs, as the mutants found them", () => {
  it("fills a slot whose name is more than one letter", async () => {
    const { fillBrief } = await import("./prompts.ts");
    const text = fillBrief({ name: "build", step: "s", answer: "a", slots: { ab: "two letters" }, body: "Hi {ab}" }, { ab: "there" });
    expect(text).toBe("Hi there");
  });

  it("drops a comment line between two lines with the line itself", async () => {
    const { loadBrief } = await import("./prompts.ts");
    const body = loadBrief("review").body;
    expect(body).toContain("one of {kinds}.\n- `source` and `ref`");
  });
});
