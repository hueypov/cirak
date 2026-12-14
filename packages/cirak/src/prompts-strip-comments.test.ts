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

// Review finding [bug]: a line that starts with a comment and has text after it made the line-comment regex run on
// to a later comment's `-->\n`, deleting the text in between.
describe("stripping comments from a brief", () => {
  it("keeps text after a comment on the same line and the lines up to the next comment", () => {
    state.text = "---\nstep: plan\nanswer: PlanDraft\nslots:\n  ticket: the ticket\n---\n<!-- a --> keep\nfoo\n<!-- b -->\nbar {ticket}\n";
    const body = loadBrief("plan").body;
    expect(body).toContain("keep");
    expect(body).toContain("foo");
    expect(body).toContain("bar {ticket}");
    expect(body).not.toContain("<!--");
    expect(body).not.toContain("-->");
  });
});
