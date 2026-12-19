import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { load } from "./config.ts";
import { type Proof, readyRules, readyToMerge } from "./ready.ts";

const made: Array<string> = [];
const xdg = process.env.XDG_CONFIG_HOME;
afterEach(() => {
  if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = xdg;
  made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const SHA = "a".repeat(40);
const TIP = "b".repeat(40);

const proof = (ci: string): Proof =>
  ({
    pr: 7,
    sha: SHA,
    head: SHA,
    criteria: [{ id: "c1", version: 1, text: "the thing works" }],
    judged: [{ id: "c1", version: 1 }],
    ci,
    tested: TIP,
    tip: TIP,
  }) as unknown as Proof;

describe("a repo with install and checks but no CI choice", () => {
  it("p3: the hosted merge decision accepts absent GitHub CI and refuses red or pending GitHub CI", () => {
    const home = mkdtempSync(join(tmpdir(), "cirak-ready-home-"));
    const root = mkdtempSync(join(tmpdir(), "cirak-ready-root-"));
    made.push(home, root);
    process.env.XDG_CONFIG_HOME = home;
    writeFileSync(
      join(root, ".cirak.toml"),
      '[checks]\ninstall = ["pnpm", "install"]\n\n[[checks.run]]\nname = "test"\nrun = ["pnpm", "test"]\n',
    );
    const config = load(root) as unknown as { github?: unknown; checks: ReadonlyArray<unknown> };
    expect(config.checks.length).toBe(1);
    expect(config.github ?? null).toBeNull();

    for (const decide of [readyToMerge, readyRules] as const) {
      expect("ready" in decide(proof("None"))).toBe(true);
      expect("ready" in decide(proof("Green"))).toBe(true);
      expect("not" in decide(proof("Red"))).toBe(true);
      expect("not" in decide(proof("Pending"))).toBe(true);
    }
  });
});
