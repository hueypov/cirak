import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, defaults, load, rulesOf } from "./config.ts";

let home: string;
let repo: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cirak-home-"));
  repo = mkdtempSync(join(tmpdir(), "cirak-repo-"));
  process.env.XDG_CONFIG_HOME = home;
});
afterEach(() => {
  delete process.env.XDG_CONFIG_HOME;
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});
const user = (text: string) => {
  const dir = join(home, "cirak");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.toml"), text);
};

describe("load", () => {
  it("is the defaults with no files", () => {
    expect(load(repo)).toEqual(defaults);
  });

  it("lets the repo win over the user file, key by key", () => {
    user('[git]\nprefix = "huey/"\n[agents.build]\nmodel = "claude:claude-sonnet-5-5"\n[fix]\nrounds = 5\n');
    writeFileSync(join(repo, ".cirak.toml"), '[fix]\nrounds = 2\n[[checks.run]]\nname = "test"\nrun = ["npm", "test"]\n');
    const config = load(repo);
    expect(config.prefix).toBe("huey/");
    expect(config.agents.build).toMatchObject({ model: "claude:claude-sonnet-5-5", backup: "claude:claude-opus-5-5" });
    expect(config.agents.review).toEqual(defaults.agents.review);
    expect(config.rounds).toBe(2);
    expect(config.checks).toEqual([{ name: "test", run: ["npm", "test"] }]);
  });

  it("reads the test files mutation runs, as tea's testFiles, and runs every test when none are named", () => {
    expect(load(repo).mutation.tests).toBeNull();
    writeFileSync(join(repo, ".cirak.toml"), '[mutation]\ntests = ["src/**/!(doc-*).test.ts"]\n');
    expect(load(repo).mutation.tests).toEqual(["src/**/!(doc-*).test.ts"]);
    writeFileSync(join(repo, ".cirak.toml"), "[mutation]\ntests = []\n");
    expect(() => load(repo)).toThrow(ConfigError);
  });

  it("refuses an unknown key and names the file", () => {
    writeFileSync(join(repo, ".cirak.toml"), "[fix]\nround = 2\n");
    expect(() => load(repo)).toThrow(ConfigError);
    expect(() => load(repo)).toThrow(/\.cirak\.toml/);
  });

  it("refuses a model without a provider", () => {
    writeFileSync(join(repo, ".cirak.toml"), '[agents.review]\nmodel = "opus"\n');
    expect(() => load(repo)).toThrow(ConfigError);
  });
});

describe("[tests] and [mutation]", () => {
  it("turn on tests first and mutation only with a test command", () => {
    expect(rulesOf(defaults)).toMatchObject({ testsFirst: false, mutation: false });
    const on = { ...defaults, tests: { ...defaults.tests, run: ["pnpm", "vitest", "run", "--reporter=json", "--outputFile={out}"] } };
    expect(rulesOf(on)).toMatchObject({ testsFirst: true, mutation: true });
    expect(rulesOf({ ...on, mutation: { ...on.mutation, on: false } })).toMatchObject({ testsFirst: true, mutation: false });
  });
});
