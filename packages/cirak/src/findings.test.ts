import { expect, it } from "vitest";
import { idOf, idsRaisedAs, type Raised } from "./findings.ts";
import type { Event } from "./lane.ts";

const raised = (line: number, fault: string): Raised => {
  const from = { source: "check", name: "bug" } as const;
  const at = { file: "a.ts", first: line, last: line };
  return { id: idOf({ kind: "code", from, at, fault }), kind: "code", from, file: at.file, fault, text: `[bug] a.ts:${line} — ${fault}`, role: "blocks" };
};
const failed = (sha: string, found: Raised): Event => ({ _tag: "ReviewFailed", sha: sha.repeat(40), findings: [found.text], raised: [found] });

it("knows a point rated noise by its id, also after it is raised again at moved lines", () => {
  const first = raised(4, "eats B");
  const again = raised(24, "eats B");
  const events = [failed("a", first), failed("b", again), failed("c", raised(4, "eats C"))];
  expect(again.text).not.toBe(first.text);
  expect([...idsRaisedAs(events, [first.text])]).toEqual([again.id]);
});
