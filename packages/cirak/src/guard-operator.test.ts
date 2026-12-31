import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { refusal } from "./guard.ts";

// Only the owner starts an operator, or takes an issue back (issue #187). A guarded agent may still name the command.

let root: string;
let copy: string;
const bash = (command: string) => refusal(copy, copy, ["/scratch"], "Bash", { command });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "guard-operator-"));
  copy = join(root, "work", "o-r-180-fix-1");
  mkdirSync(copy, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("a guarded agent and cirak operator", () => {
  it("p3: a command that runs cirak operator is refused, and the reason says to stop and leave it to the owner", () => {
    const takeBack = "cirak operator --issue 180 --take-issue bora-other --take-over";
    const runs = [
      "cirak operator",
      "cirak operator --issue 180",
      takeBack,
      `cd ${copy} && ${takeBack}`,
      `/usr/local/bin/${takeBack}`,
      `cd ${copy} && /usr/local/bin/${takeBack}`,
      `kalfa ${takeBack}`,
      `bash -c '${takeBack}'`,
      `bash -c "${takeBack}"`,
    ];
    for (const command of runs) {
      const why = bash(command);
      expect(why, command).not.toBeNull();
      expect(why, command).toMatch(/\bstop\b/i);
      expect(why, command).toMatch(/\bowner\b/i);
    }
  });

  it("p4: the agent's own cirak commands, and a search or commit message that mentions cirak operator, go through", () => {
    const fine = [
      "cirak workspace --repo o/r --issue 180 --step Fix",
      "cirak built --repo o/r --issue 180 --report-file /scratch/r.json",
      "cirak fixed --repo o/r --issue 180 --report-file /scratch/r.json",
      `cd ${copy} && cirak fixed --repo o/r --issue 180 --report-file /scratch/r.json`,
      `cirak record --repo o/r --issue 180 --step Fix --event '{"_tag":"Stuck","reason":"needs a person"}'`,
      'grep -rn "cirak operator" packages/cirak/src',
      "grep -n 'cirak operator --issue' README.md",
      'grep -rnE "cirak next|cirak operator" packages/cirak/src',
      'git commit -m "Refuse cirak operator for a guarded agent"',
      "git commit -m 'cirak operator is only for the owner'",
      'git commit -m "Guard the agent; cirak operator is refused"',
    ];
    for (const command of fine) expect(bash(command), command).toBeNull();
  });
});
