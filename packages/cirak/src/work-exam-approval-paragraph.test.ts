import { describe, expect, it } from "vitest";
import type { Event, Lane } from "./lane.ts";
import { commentOf } from "./work.ts";

// Owner decision, review round 3: in a passed rule-change review's comment, the words that name the PR are their
// own paragraph after the advice list, never inside its last item.

const sha = "a".repeat(40);
const waiting = { _tag: "AwaitExamOk", pr: 7 } as unknown as Lane;
const x = "the rule could name the file";
const y = "wording of the error";

describe("closing words after rule-change advice", () => {
  it("the words that name the PR are their own paragraph after the advice list", () => {
    const text = commentOf({ _tag: "ExamReviewed", sha, advice: [x, y] } as Event, waiting);
    const paragraphs = text.split(/\n[ \t]*\n/);
    const list = paragraphs.findIndex((p) => p.includes(`2. ${y}`));
    expect(list).toBeGreaterThanOrEqual(0);
    const items = paragraphs[list]!.split("\n");
    expect(items[items.length - 1]!.trim()).toBe(`2. ${y}`);
    expect(paragraphs[list]).not.toContain("#7");
    const closing = paragraphs.findIndex((p) => p.includes("#7"));
    expect(closing).toBeGreaterThan(list);
  });
});
