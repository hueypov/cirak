import { describe, expect, it } from "vitest";
import { examPrompt } from "./exam.ts";
import { mutantsPrompt } from "./mutation.ts";
import type { Survived } from "./mutant.ts";
import { findingProperties, writerPrompt } from "./testwriter.ts";

// The issue's title and body. The value fits each shape a fix may give the ask: the old `issue` string (as a String
// object), or an `issue` record with number, title and body, plus the body and title on the ask itself.
const TITLE = "Grow the soup";
const BODY = "The body says BODY-MARK-42 and nothing else.";
const issueValue = Object.assign(new String(`#7 (${TITLE})`), { number: 7, title: TITLE, body: BODY });
const ticketValue = Object.assign(new String(`# ${TITLE}\n\n${BODY}`), { number: 7, title: TITLE, body: BODY });
const issueFields = { issue: issueValue, ticket: ticketValue, title: TITLE, body: BODY, issueBody: BODY, issueTitle: TITLE } as never as { issue: string };

const survived = [
  { mutant: "src/a.ts:1:2:abcdef", mutator: "StringLiteral", original: '"x"', replacement: '""' },
] as unknown as ReadonlyArray<Survived>;

const writerAsk = {
  issue: "#7 T",
  plan: "p",
  base: "abc",
  on: "default" as const,
  properties: findingProperties(["x"]),
  decisions: [],
  api: null,
  box: { includes: ["**/*.test.ts"], taken: [] },
  testCommand: ["pnpm", "vitest", "run"],
  redo: null,
};

const mutantsAsk = { issue: "#7", head: "abc", survived, includes: ["**/*.test.ts"], taken: [], note: null };

const examAsk = { issue: "#7", changes: [{ path: "AGENTS.md", change: "add a rule", why: "the ticket asks" }], redo: null };

/** The text under "# The ticket", up to the next top-level heading. */
const ticketSection = (text: string): string => {
  const start = text.indexOf("# The ticket\n");
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = text.slice(start + "# The ticket\n".length);
  const end = rest.search(/\n# /);
  return end < 0 ? rest : rest.slice(0, end);
};

const expectFencedTicket = (text: string) => {
  const section = ticketSection(text);
  expect(section).toContain(TITLE);
  expect(section).toContain(BODY);
  expect(section).toMatch(/```[^\n]*\n[\s\S]*BODY-MARK-42[\s\S]*\n```/);
};

/** An empty inline code span, as `` with no command between, not part of a ``` fence. */
const EMPTY_SPAN = /(^|[^`])``(?!`)/m;

describe("the ticket slot of the exam, test writer and mutants prompts", () => {
  it("writerPrompt's ticket holds the issue's title and body, fenced", () => {
    expectFencedTicket(writerPrompt({ ...writerAsk, ...issueFields }));
  });

  it("mutantsPrompt's ticket holds the issue's title and body, fenced", () => {
    expectFencedTicket(mutantsPrompt({ ...mutantsAsk, ...issueFields }));
  });

  it("examPrompt's ticket holds the issue's title and body, fenced", () => {
    expectFencedTicket(examPrompt({ ...examAsk, ...issueFields }));
  });
});

describe("a repo with no test command", () => {
  it("writerPrompt never shows a missing test command as an empty command", () => {
    for (const testCommand of [null, []]) {
      const text = writerPrompt({ ...writerAsk, testCommand: testCommand as never });
      expect(text).not.toMatch(EMPTY_SPAN);
      expect(text).not.toContain("runs each with  after you");
    }
  });

  it("mutantsPrompt never shows a missing test command as an empty command", () => {
    for (const testCommand of [undefined, null, []]) {
      const text = mutantsPrompt({ ...mutantsAsk, testCommand: testCommand as never });
      expect(text).not.toMatch(EMPTY_SPAN);
      expect(text).not.toContain("runs it with  after you");
    }
  });

  it("a set test command is still named in both prompts", () => {
    expect(writerPrompt(writerAsk)).toContain("`pnpm vitest run`");
    expect(mutantsPrompt({ ...mutantsAsk, testCommand: ["pnpm", "vitest", "run"] })).toContain("`pnpm vitest run`");
  });
});
