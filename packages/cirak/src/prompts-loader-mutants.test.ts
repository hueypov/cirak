import { describe, expect, it, vi } from "vitest";

// The brief file's text, as the test sets it. readFileSync gives it for any brief (`*.md`) prompts.ts reads.
const state = vi.hoisted(() => ({ text: "" }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((path: unknown, ...rest: ReadonlyArray<unknown>) =>
    String(path).endsWith(".md") ? state.text : (actual.readFileSync as (...a: ReadonlyArray<unknown>) => unknown)(path, ...rest)) as typeof actual.readFileSync;
  return { ...actual, default: { ...actual, readFileSync }, readFileSync };
});

const { loadBrief } = await import("./prompts.ts");

describe("loadBrief, as the mutants found it", () => {
  it("leaves one blank line where a comment sat between two blank lines", () => {
    state.text = "---\nstep: plan\nanswer: PlanDraft\n---\na\n\n<!-- c -->\n\nb\n";
    expect(loadBrief("plan").body).toBe("a\n\nb");
  });

  it("refuses a file whose frontmatter does not open on its first line", () => {
    state.text = "x---\nstep: plan\nanswer: PlanDraft\n---\nbody\n";
    expect(() => loadBrief("plan")).toThrow("briefs/plan.md has no frontmatter");
  });

  it("refuses a frontmatter with no step", () => {
    state.text = "---\nanswer: PlanDraft\n---\nbody\n";
    expect(() => loadBrief("plan")).toThrow("briefs/plan.md: the frontmatter needs step and answer");
  });
});
