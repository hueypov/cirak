import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Review finding (c3): the comment on examPrompt's ticket slot said tea fills it with ticketWords(at), fenced
// (program.ts:757). Tea's exam at.tell (program.ts:1090) fills `ticket: `${at.title}\n\n${at.body}``.
const source = readFileSync(new URL("./exam.ts", import.meta.url), "utf8");

/** The comment lines right above the `ticket:` slot inside examPrompt. */
const ticketComment = (): string => {
  const start = source.indexOf("export const examPrompt");
  expect(start).toBeGreaterThanOrEqual(0);
  const lines = source.slice(start).split("\n");
  const at = lines.findIndex((l) => /^\s*ticket:/.test(l));
  expect(at).toBeGreaterThan(0);
  const comment: Array<string> = [];
  for (let i = at - 1; i >= 0 && /^\s*(\/\/|\/?\*)/.test(lines[i]!); i--) comment.unshift(lines[i]!);
  return comment.join("\n");
};

describe("the exam prompt's ticket slot comment", () => {
  it("cites tea's real fill at program.ts:1090 and not ticketWords", () => {
    const comment = ticketComment();
    expect(comment).toContain("program.ts:1090");
    expect(comment).not.toContain("tea: ticketWords(at)");
  });
});
