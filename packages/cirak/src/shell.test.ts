import { describe, expect, it } from "vitest";
import { refusal } from "./guard.ts";
import { ranBy } from "./shell.ts";

const bash = (command: string) => refusal("/copy", "/copy", ["/tmp"], "Bash", { command });
const doc = (first: string, body: string) => `${first} <<'EOF'\n${body}\nEOF`;

describe("the commands a shell line runs", () => {
  it("reads quotes, separators, comments and here-documents as the shell does", () => {
    expect(ranBy(`cd /a && x "b; c" 'd|e' f\\ g # don't\ny`).map((r) => r.words)).toEqual([["cd", "/a"], ["x", "b; c", "d|e", "f g"], ["y"]]);
    expect(ranBy(`${doc("cat > a.md", "it's one\ntwo")}\nnext`)).toEqual([
      { words: ["cat", ">", "a.md"], input: ["it's one\ntwo"] },
      { words: ["next"], input: [] },
    ]);
    expect(ranBy('a "$(b c)" `d`').map((r) => r.words)).toEqual([["a", "", ""], ["b", "c"], ["d"]]);
  });

  it("the guard refuses cirak operator however the line runs it", () => {
    for (const command of [
      "(cirak operator)",
      'echo "$(cirak operator --issue 1)"',
      "echo `cirak operator`",
      "if true; then cirak operator; fi",
      "A=1 cirak operator",
      "env A=1 timeout 5 cirak operator",
      "pnpm exec kalfa cirak operator",
      "node packages/cirak/src/bin.ts operator",
      "cirak --log-level debug operator",
      "cirak \\\n  operator --issue 1",
      "bash -lc 'cd /copy && cirak operator'",
      doc("bash", "cirak operator"),
      "# don't\ncirak operator",
      `${doc("cat > a.md", "it's")}\ncirak operator`,
    ])
      expect(bash(command), command).toMatch(/owner/);
  });

  it("the guard lets text that names cirak operator through", () => {
    for (const command of [
      doc("cat > notes.md", "To start one:\ncirak operator --issue 1\nIt's done."),
      `git commit -m "$(${doc("cat", "Guard it\n\ncirak operator is refused (it's the owner's)")}\n)"`,
      "ls # cirak operator",
      "cirak record --step Fix --event operator",
      "git commit -m 'Guard it\n\ncirak operator is refused'",
    ])
      expect(bash(command), command).toBeNull();
  });
});
