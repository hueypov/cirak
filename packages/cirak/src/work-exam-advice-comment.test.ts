import { describe, expect, it } from "vitest";
import type { Event, Lane } from "./lane.ts";
import { commentOf, issueLineOf } from "./work.ts";

// Advice on the rule changes' review is shown to the owner, and no advice adds nothing.

const sha = "a".repeat(40);
const waiting = { _tag: "AwaitExamOk", pr: 7 } as unknown as Lane;
const exam = { _tag: "Exam", redo: null } as unknown as Lane;
const url = "https://github.com/acme/web/pull/7";
const x = "the rule could name the file";
const y = "wording of the error";

describe("advice on the rule changes' review", () => {
  it("a passed rule-change review lists its advice and names the PR", () => {
    const text = commentOf({ _tag: "ExamReviewed", sha, advice: [x, y] } as Event, waiting);
    expect(text).toContain("Advice, not blocking");
    expect(text).toContain(`1. ${x}`);
    expect(text).toContain(`2. ${y}`);
    expect(text).toContain("#7");
  });

  it("a passed rule-change review with no advice adds nothing in its place", () => {
    const withAdvice = commentOf({ _tag: "ExamReviewed", sha, advice: [x] } as Event, waiting);
    const without = commentOf({ _tag: "ExamReviewed", sha } as Event, waiting);
    expect(without).not.toContain(x);
    expect(without).toBe(withAdvice.replace(/\n\nAdvice[^]*?1\. the rule could name the file/, ""));
  });

  it("rule changes sent back with no advice add nothing after the note", () => {
    const base = { _tag: "ExamRedo", note: "fix the key", findings: ["fix the key"] };
    const withAdvice = commentOf({ ...base, advice: [x] } as unknown as Event, exam);
    const without = commentOf(base as unknown as Event, exam);
    expect(withAdvice).toContain(x);
    expect(without).toBe(withAdvice.replace(/\n\nAdvice[^]*$/, ""));
  });

  it("the issue line of a passed rule-change review counts its advice", () => {
    const line = issueLineOf({ _tag: "ExamReviewed", sha, advice: [x, y] } as Event, waiting, 7, url);
    expect(line).toMatch(/\b2\b[^.]*advice/i);
  });

  it("the issue line of rule changes sent back counts their advice", () => {
    const line = issueLineOf({ _tag: "ExamRedo", note: "fix the key", findings: ["fix the key"], advice: [x, y] } as unknown as Event, exam, 7, url);
    expect(line).toMatch(/\b2\b[^.]*advice/i);
  });
});
