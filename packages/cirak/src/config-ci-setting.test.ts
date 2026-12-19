import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { load, loadCommitted } from "./config.ts";

const made: Array<string> = [];
const xdg = process.env.XDG_CONFIG_HOME;
beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), "cirak-config-ci-home-"));
  made.push(home);
  process.env.XDG_CONFIG_HOME = home;
});
afterEach(() => {
  if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = xdg;
  made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const settings = (github: string) => `[checks]
install = ["pnpm", "install"]
github = "${github}"

[[checks.run]]
name = "test"
run = ["pnpm", "test"]
`;

describe("checks.github in .cirak.toml", () => {
  it("p1: every, required and none reach local CI from the checkout and the committed settings", () => {
    for (const github of ["every", "required", "none"] as const) {
      const root = mkdtempSync(join(tmpdir(), "cirak-config-ci-"));
      made.push(root);
      writeFileSync(join(root, ".cirak.toml"), settings(github));
      const fromCheckout = load(root) as unknown as { github: unknown };
      const fromCommitted = loadCommitted(settings(github), "acme/web:.cirak.toml") as unknown as { github: unknown };
      expect(fromCheckout.github).toBe(github);
      expect(fromCommitted.github).toBe(github);
    }
  });

  it("p2: an unsupported checks.github value is refused naming the file and checks.github", () => {
    const label = "acme/web@main:.cirak.toml";
    let message = "";
    try {
      loadCommitted(settings("sometimes"), label);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain(label);
    expect(message).toMatch(/checks/);
    expect(message).toMatch(/github/);
  });
});
