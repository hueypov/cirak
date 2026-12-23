import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkPr } from "./check.ts";
import { type Config, defaults } from "./config.ts";

const made: Array<string> = [];
afterEach(() => made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** A bare origin whose main has `ok` or not, a PR #1 whose head has `ok` or not, and the project folder: a clone of it. */
const world = (mainOk: boolean, prOk: boolean) => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-check-test-"));
  made.push(dir);
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  const commit = (ok: boolean, message: string) => {
    writeFileSync(join(work, "ok"), ok ? "yes" : "");
    if (!ok) rmSync(join(work, "ok"));
    writeFileSync(join(work, "n"), message);
    sh(work, "add", "-A");
    sh(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", message);
    return sh(work, "rev-parse", "HEAD");
  };
  commit(mainOk, "main");
  sh(work, "push", "-q", origin, "main");
  const head = commit(prOk, "pr");
  sh(work, "push", "-q", origin, "HEAD:refs/pull/1/head");
  const clone = join(dir, "project");
  execFileSync("git", ["clone", "-q", origin, clone]);
  return { clone, head };
};

const config: Config = { ...defaults, checks: [{ name: "has-ok", run: ["test", "-f", "ok"] }] };

describe("checkPr", () => {
  it("is green when the check passes at the head", async () => {
    const { clone, head } = world(true, true);
    expect(await checkPr(clone, 1, head, config)).toEqual({ _tag: "Green", ran: ["has-ok"] });
  });

  it("is red when the PR broke a check main passes", async () => {
    const { clone, head } = world(true, false);
    expect(await checkPr(clone, 1, head, config)).toMatchObject({ _tag: "Red", name: "has-ok" });
  });

  it("says main is red when the check fails on main too", async () => {
    const { clone, head } = world(false, false);
    expect(await checkPr(clone, 1, head, config)).toMatchObject({ _tag: "MainRed", name: "has-ok" });
  });

  it("refuses a head that is not the one expected", async () => {
    const { clone } = world(true, true);
    expect(await checkPr(clone, 1, "0".repeat(40), config)).toMatchObject({ _tag: "Broken" });
  });
});
