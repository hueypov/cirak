import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, defaults, load, loadCommitted, rulesOf } from "./config.ts";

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

/** The settings with this `.cirak.toml`, as `cirak config` reads them and as a lane does. */
const both = (text: string) => {
  writeFileSync(join(repo, ".cirak.toml"), text);
  return [load(repo), loadCommitted(text, "acme/web@main:.cirak.toml")];
};

describe("load", () => {
  it("is the defaults with no files", () => {
    expect(load(repo)).toEqual(defaults);
  });

  it("lays the repo file over the user file, and keeps what only the user file sets", () => {
    user('[git]\nprefix = "huey/"\n[agents.build]\nmodel = "claude:claude-sonnet-5-5"\n[fix]\nrounds = 5\n');
    writeFileSync(join(repo, ".cirak.toml"), '[fix]\nrounds = 2\n[[checks.run]]\nname = "test"\nrun = ["npm", "test"]\n');
    const config = load(repo);
    expect(config.prefix).toBe("huey/");
    expect(config.agents.build).toMatchObject({ model: "claude:claude-sonnet-5-5", backup: "claude:claude-opus-5-5" });
    expect(config.agents.review).toEqual(defaults.agents.review);
    expect(config.rounds).toBe(2);
    expect(config.checks).toEqual([{ name: "test", run: ["npm", "test"] }]);
  });

  it("p1: takes all four model settings of a step from the user file when both files set them", () => {
    user('[agents.build]\nmodel = "claude:mine"\nbackup = "claude:my-backup"\neffort = "low"\nbudget = 3\n');
    for (const config of both('[agents.build]\nmodel = "codex:repo"\nbackup = "codex:repo-backup"\neffort = "max"\nbudget = 9\n'))
      expect(config.agents.build).toEqual({ model: "claude:mine", backup: "claude:my-backup", effort: "low", budget: 3 });
  });

  it("p2, p3: falls back to the repo's models for each key and step the user file leaves out", () => {
    user('[agents.build]\nmodel = "claude:mine"\n');
    const repoText = '[agents.build]\nmodel = "codex:repo"\neffort = "max"\nbudget = 9\n[agents.plan]\nmodel = "codex:repo-plan"\n';
    for (const config of both(repoText)) {
      expect(config.agents.build).toEqual({ model: "claude:mine", backup: defaults.agents.build.backup, effort: "max", budget: 9 });
      expect(config.agents.plan).toEqual({ ...defaults.agents.plan, model: "codex:repo-plan" });
    }
  });

  it("p4: takes every other setting from the repo when both files set it", () => {
    const text = (who: string, n: number, on: boolean, method: string) => `
[git]
prefix = "${who}/"
[checks]
install = ["${who}"]
within = ${n}
run = [{ name = "${who}", run = ["${who}"] }]
[ship]
ask = ${on}
method = "${method}"
[fix]
rounds = ${n}
[exam]
paths = ["${who}"]
[tests]
run = ["${who}"]
includes = ["${who}"]
[mutation]
on = ${on}
most = ${n}
typecheck = ["${who}"]
tests = ["${who}"]
`;
    user(text("mine", 3, false, "merge"));
    for (const config of both(text("repo", 7, true, "rebase")))
      expect(config).toMatchObject({
        prefix: "repo/",
        install: ["repo"],
        within: 7,
        checks: [{ name: "repo", run: ["repo"] }],
        ship: { ask: true, method: "rebase" },
        rounds: 7,
        exam: ["repo"],
        tests: { run: ["repo"], includes: ["repo"] },
        mutation: { on: true, most: 7, typecheck: ["repo"], tests: ["repo"] },
      });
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
