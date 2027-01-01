import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { refusal } from "./guard.ts";

// Only the owner shares a lane's work (issue #181). A guarded agent may still name the command.

let root = "";
let copy = "";
const bash = (command: string) => refusal(copy, copy, ["/scratch"], "Bash", { command });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "guard-share-"));
  copy = join(root, "work", "o-r-181-fix-1");
  mkdirSync(copy, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("p25: a guarded agent that runs cirak share is blocked and told to leave it to the owner", () => {
  const command = "cirak share --issue 181 --public";
  for (const run of ["cirak share --issue 181", command, `cd ${copy} && ${command}`, `/usr/local/bin/${command}`, `bash -c '${command}'`]) {
    const why = bash(run);
    expect(why, run).not.toBeNull();
    expect(why, run).toMatch(/owner/i);
  }
  for (const fine of ['grep -rn "cirak share" README.md', 'git commit -m "Explain cirak share"']) expect(bash(fine), fine).toBeNull();
});
