import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cwdsOf, rowsOf, stopLeftIn, strayPids } from "./strays.ts";

describe("strayPids", () => {
  const rows = [
    { pid: 10, ppid: 1 }, // the child's shell, in the copy
    { pid: 11, ppid: 10 }, // cirak built, run from it
    { pid: 20, ppid: 1 }, // a dev server left in the copy
    { pid: 21, ppid: 20 }, // its worker, in another folder
    { pid: 30, ppid: 1 }, // something elsewhere
  ];
  const cwds = [
    { pid: 10, cwd: "/w/o-r-7-build-1" },
    { pid: 11, cwd: "/w/o-r-7-build-1" },
    { pid: 20, cwd: "/w/o-r-7-build-1/web" },
    { pid: 21, cwd: "/" },
    { pid: 30, cwd: "/w/o-r-7-build-10" },
  ];

  it("stops what runs in the copy and under it, never this process or what is above it", () => {
    expect(strayPids(["/w/o-r-7-build-1"], cwds, rows, 11)).toEqual([20, 21]);
    expect(strayPids(["/w/o-r-7-build-1"], cwds, rows, 99)).toEqual([10, 11, 20, 21]);
    expect(strayPids([], cwds, rows, 11)).toEqual([]);
  });

  it("reads lsof and ps", () => {
    expect(cwdsOf("p10\nfcwd\nn/a b\np11\nfcwd\nn/c\n")).toEqual([
      { pid: 10, cwd: "/a b" },
      { pid: 11, cwd: "/c" },
    ]);
    expect(rowsOf("  10     1\n 11 10\nbad\n")).toEqual([
      { pid: 10, ppid: 1 },
      { pid: 11, ppid: 10 },
    ]);
  });
});

describe("stopLeftIn", () => {
  it("stops a process left running in a copy", async () => {
    const copy = mkdtempSync(join(tmpdir(), "strays-"));
    const left = spawn("sleep", ["60"], { cwd: copy, stdio: "ignore" });
    const ended = new Promise<NodeJS.Signals | null>((done) => left.once("exit", (_, signal) => done(signal)));
    await new Promise((r) => setTimeout(r, 200));
    try {
      expect(stopLeftIn([copy])).toBe(1);
      expect(await ended).toBe("SIGTERM");
    } finally {
      left.kill("SIGKILL");
      rmSync(copy, { recursive: true, force: true });
    }
  }, 15_000);
});
