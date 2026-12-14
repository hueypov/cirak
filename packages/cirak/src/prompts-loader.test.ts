import { describe, expect, it, vi } from "vitest";

// The brief file's text, as each test sets it. readFileSync gives it for any brief (`*.md`) prompts.ts reads.
const state = vi.hoisted(() => ({ text: "" }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((path: unknown, ...rest: ReadonlyArray<unknown>) =>
    String(path).endsWith(".md") ? state.text : (actual.readFileSync as (...a: ReadonlyArray<unknown>) => unknown)(path, ...rest)) as typeof actual.readFileSync;
  return { ...actual, default: { ...actual, readFileSync }, readFileSync };
});

const { loadBrief } = await import("./prompts.ts");

const file = (front: string, body: string) => `---\n${front}\n---\n${body}`;

describe("loadBrief, on a brief file's own text", () => {
  it("reads a slot whose description follows its colon with no space", () => {
    state.text = file("step: build\nanswer: Built\nslots:\n  start:words", "{start}");
    expect(loadBrief("build").slots).toEqual({ start: "words" });
  });

  it("drops the spaces after a slot's description", () => {
    state.text = file("step: build\nanswer: Built\nslots:\n  start: words   ", "{start}");
    expect(loadBrief("build").slots).toEqual({ start: "words" });
  });

  it("drops the spaces after a top-level field's value", () => {
    state.text = file("step: build   \nanswer: Built\nslots:\n  start: words", "{start}");
    expect(loadBrief("build").step).toBe("build");
  });

  it("drops the blank lines around the body", () => {
    state.text = file("step: build\nanswer: Built\nslots:\n  start: words", "\n\nHello {start}\n\n");
    expect(loadBrief("build").body).toBe("Hello {start}");
  });

  it("drops a comment after text on a line, and keeps the line and its end", () => {
    state.text = file("step: build\nanswer: Built\nslots:\n  start: words", "Keep this <!-- why: a note -->\nNext line {start}");
    expect(loadBrief("build").body).toBe("Keep this \nNext line {start}");
  });
});
