import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Named accounts in the settings (issue #141). The commands, git, the files and the store are real; GitHub is a
// stand-in, and origin is a bare folder on this machine.

vi.mock("./forge.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./forge.ts")>();
  const { Effect: E, Layer } = await import("effect");
  const assignees: Array<string> = [];
  const fake = {
    canonical: (r: unknown) => E.succeed(r),
    login: () => E.succeed("ada-signed-in"),
    assignees: () => E.sync(() => [...assignees]),
    assign: (_repo: unknown, _n: number, login: string) => E.sync(() => void assignees.push(login)),
    unassign: () => E.die("not used in this test"),
    issue: (_repo: unknown, n: number) =>
      E.succeed({ number: n, title: "Post once", body: "posts once", open: true, labels: [], url: `https://github.com/acme/web/issues/${n}`, comments: [] }),
    comment: () => E.succeed({ url: "https://github.com/acme/web/issues/1#issuecomment-1" }),
    setLabel: () => E.void,
  };
  return { ...actual, layer: Layer.succeed(actual.Forge, fake as never) };
});

import { command } from "./command.ts";
import { AGENT_STEPS, ConfigError, defaults, load, loadCommitted, rulesOf, targetOf } from "./config.ts";
import { failureLine } from "./failure.ts";
import type { Event } from "./lane.ts";
import * as StoreLive from "./store.ts";

const repo = { owner: "acme", name: "web" };
const LABEL = "acme/web@main:.cirak.toml";
const OPUS = "claude-opus-5-6";

let dir = "";
let work = "";
let printed: Array<string> = [];

const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-C", work, ...args], { stdio: "ignore" });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "accounts-"));
  work = join(dir, "work");
  mkdirSync(join(dir, "config", "cirak"), { recursive: true });
  vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
  vi.stubEnv("CIRAK_HOME", join(dir, "home"));
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  printed = [];
  vi.spyOn(process, "cwd").mockReturnValue(work);
  vi.spyOn(console, "log").mockImplementation((line: unknown) => void printed.push(String(line)));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const writeUser = (text: string) => writeFileSync(join(dir, "config", "cirak", "config.toml"), text);
const writeRepo = (text: string) => writeFileSync(join(work, ".cirak.toml"), text);

/** Commits this `.cirak.toml` on the default branch of an origin that reads as github.com/acme/web. */
const publish = (text: string) => {
  const origin = join(dir, "github.com", "acme", "web.git");
  mkdirSync(join(dir, "github.com", "acme"), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  git("remote", "add", "origin", origin);
  writeRepo(text);
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "settings");
  git("push", "-q", "origin", "main");
};

/** Runs a real `cirak` command. Answers what bin.ts prints when it is refused; null when it went through. */
const cirak = (...args: ReadonlyArray<string>): Promise<string | null> =>
  Effect.runPromise(
    (Command.runWith(command, { version: "0.0.0" })(args) as Effect.Effect<void, unknown, never>).pipe(
      Effect.as(null),
      Effect.catchCause((cause) => Effect.succeed(failureLine(cause))),
      Effect.provide(NodeServices.layer),
    ) as Effect.Effect<string | null>,
  );

/** The message `use` was refused with; null when it was not. */
const refusalOf = (use: () => unknown, label: string): string | null => {
  try {
    use();
    return null;
  } catch (error) {
    expect(error, label).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
};

type Named = "user" | "repo";

/** Checks a refusal is one line with no stack, and that the first file it names is the one at fault. */
const oneLine = (line: string | null, file: Named, label: string): string => {
  expect(line, `refused: ${label}`).not.toBeNull();
  const said = line!.trim();
  expect(said, `one line: ${label}`).not.toMatch(/[\r\n]/);
  expect(said, `no stack: ${label}`).not.toMatch(/\.ts:\d+/);
  const first = /\.cirak\.toml|cirak\/config\.toml/.exec(said)?.[0];
  expect(first, `names the file: ${label}`).toBe(file === "user" ? "cirak/config.toml" : ".cirak.toml");
  return said;
};

const namesKey = (line: string, step: string, key: string, label: string) =>
  expect(line, `names the step and key: ${label}`).toMatch(new RegExp(`agents\\W+${step}\\W+${key}\\b`));

const SECOND = `[accounts.second]\nprovider = "claude"\nt3 = "claudeAgent_second"\nconfig_dir = "~/.claude-second"\n`;
const onBoth = (step: string) => `[agents.${step}]\nmodel = "claude:${OPUS}"\nbackup = "second:${OPUS}"\n`;

describe("named accounts in the settings", () => {
  it("p1: loads the same model on two accounts for two steps, and gives the account's folder as a full path", () => {
    writeUser(`${SECOND}${onBoth("build")}${onBoth("plan")}`);
    for (const config of [load(work), loadCommitted(null, LABEL), loadCommitted("", LABEL)]) {
      for (const step of ["build", "plan"] as const)
        expect(config.agents[step]).toMatchObject({ model: `claude:${OPUS}`, backup: `second:${OPUS}` });
      expect(config.accounts.second).toEqual({
        provider: "claude",
        t3: "claudeAgent_second",
        configDir: join(homedir(), ".claude-second"),
      });
    }
  });

  it("p2: next at Build and at Fix gives the second account's T3 id as the backup", async () => {
    writeUser(`${SECOND}${onBoth("build")}${onBoth("fix")}`);
    publish("[fix]\nrounds = 3\n");
    const rules = { ...rulesOf(defaults), rounds: 3 };
    const toBuild: ReadonlyArray<Event> = [
      { _tag: "Triaged", doneWhen: ["posts once"] },
      { _tag: "Planned", plan: "the plan" },
      { _tag: "PlanApproved" },
    ];
    const sha = "9".repeat(40);
    const toFix = [
      ...toBuild,
      { _tag: "Built" },
      { _tag: "ChecksPassed", sha },
      { _tag: "ReviewFailed", sha, findings: ["it posts twice"] },
    ] as ReadonlyArray<Event>;
    for (const [step, issue, events] of [["Build", 11, toBuild], ["Fix", 12, toFix]] as const) {
      await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* StoreLive.Store;
          let kept = yield* store.read(repo, issue, rules);
          for (const event of events) kept = yield* store.append(repo, issue, kept, event, rules);
        }).pipe(Effect.provide(StoreLive.layer)) as Effect.Effect<void>,
      );
      printed = [];
      expect(await cirak("next", "--issue", String(issue)), step).toBeNull();
      expect(printed, step).toHaveLength(1);
      expect(JSON.parse(printed[0]!), step).toMatchObject({
        step,
        target: { providerInstanceId: "claudeAgent", model: OPUS },
        backup: { providerInstanceId: "claudeAgent_second", model: OPUS },
      });
    }
  }, 60_000);

  it("p3: operator prints the T3 id of the account its model names", async () => {
    // The operator runs on T3 alone, so its account needs no login folder.
    writeUser(`[accounts.second]\nt3 = "claudeAgent_second"\n[agents.operator]\nmodel = "second:${OPUS}"\n`);
    publish("");
    expect(await cirak("operator", "--issue", "13")).toBeNull();
    expect(printed).toHaveLength(1);
    expect((JSON.parse(printed[0]!) as { target: unknown }).target).toEqual({ providerInstanceId: "claudeAgent_second", model: OPUS });
  }, 60_000);

  it("p4: config refuses an unknown account name in one line with the file, the key and an example that loads", async () => {
    const cases = [
      { file: "user", step: "plan", key: "backup", name: "secnd" },
      { file: "user", step: "build", key: "model", name: "claudeAgent_second" },
      { file: "repo", step: "review", key: "backup", name: "claudeAgent" },
      { file: "repo", step: "operator", key: "model", name: "cursor" },
    ] as const;
    for (const { file, step, key, name } of cases) {
      const label = `${file} ${step} ${key} ${name}`;
      const settings = (value: string) => {
        const text = `[agents.${step}]\n${key} = "${value}"\n`;
        writeUser(file === "user" ? SECOND + text : SECOND);
        writeRepo(file === "repo" ? text : "");
      };
      settings(`${name}:${OPUS}`);
      const line = oneLine(await cirak("config"), file, label);
      namesKey(line, step, key, label);
      expect(line, label).toContain(name);
      // An example fits when the settings take it in the same place.
      const examples = [...line.matchAll(/(?<![\w-])(?:claude|codex|second):[A-Za-z0-9][\w.-]*/g)].map((m) => m[0].replace(/\.+$/, ""));
      expect(examples.length, `an example: ${label}`).toBeGreaterThan(0);
      settings(examples.at(-1)!);
      expect(await cirak("config"), `the example loads: ${label}`).toBeNull();
    }
    // Only values in force are checked: here the user file's own backup wins over the repo's.
    writeUser(`[agents.plan]\nbackup = "claude:${OPUS}"\n`);
    writeRepo(`[agents.plan]\nbackup = "nobody:${OPUS}"\n`);
    expect(await cirak("config")).toBeNull();
  }, 60_000);

  it("p5: refuses a step on an account that lacks what the step runs on, and names the missing key", () => {
    const T3 = 't3 = "claudeAgent_second"\n';
    const PROVIDER = 'provider = "claude"\n';
    const FOLDER = 'config_dir = "~/.claude-second"\n';
    for (const step of AGENT_STEPS) {
      const onT3 = step === "operator" || step === "build" || step === "fix";
      const lacking = onT3
        ? [{ has: PROVIDER + FOLDER, missing: /\bt3\b/ }]
        : [
            { has: T3, missing: /\b(provider|config_dir)\b/ },
            { has: T3 + PROVIDER, missing: /\bconfig_dir\b/ },
          ];
      for (const key of ["model", "backup"]) {
        const agent = `[agents.${step}]\n${key} = "second:${OPUS}"\n`;
        for (const file of ["user", "repo"] as const) {
          for (const { has, missing } of lacking) {
            const label = `${file} ${step} ${key}, account has ${has}`;
            const account = `[accounts.second]\n${has}`;
            writeUser(file === "user" ? account + agent : account);
            writeRepo(file === "repo" ? agent : "");
            const line = oneLine(refusalOf(() => load(work), label), file, label);
            namesKey(line, step, key, label);
            expect(line, label).toMatch(missing);
          }
        }
        // The account may leave out what this step does not use.
        writeUser(`[accounts.second]\n${onT3 ? T3 : PROVIDER + FOLDER}${agent}`);
        writeRepo("");
        expect(refusalOf(() => load(work), step), `${step} ${key}`).toBeNull();
      }
    }
  });

  it("p6: refuses a malformed account in one line with the file and the account's key", () => {
    const both = (label: string) => [
      refusalOf(() => load(work), label),
      refusalOf(() => loadCommitted("", LABEL), label),
    ];
    for (const name of ["claude", "codex"]) {
      writeUser(`[accounts.${name}]\nprovider = "claude"\nconfig_dir = "~/.other-login"\n`);
      for (const refusal of both(name)) {
        expect(oneLine(refusal, "user", name), name).toMatch(new RegExp(`accounts\\W+${name}\\b`));
      }
    }
    writeUser('[accounts.second]\nconfig_dir = "~/.other-login"\n');
    for (const refusal of both("no provider")) {
      const line = oneLine(refusal, "user", "no provider");
      expect(line).toMatch(/accounts\W+second\b/);
      expect(line).toMatch(/\bprovider\b/);
      expect(line).toMatch(/\b(claude|codex)\b/);
    }
    for (const folder of ["other-login", "./other-login", "../other-login"]) {
      writeUser(`[accounts.second]\nprovider = "claude"\nconfig_dir = "${folder}"\n`);
      for (const refusal of both(folder)) {
        const line = oneLine(refusal, "user", folder);
        expect(line, folder).toMatch(/accounts\W+second\W+config_dir\b/);
        expect(line, `shows what fits: ${folder}`).toContain("~/");
      }
    }
    // A good account, in the wrong file.
    writeUser("");
    writeRepo(SECOND);
    for (const refusal of [refusalOf(() => load(work), "repo"), refusalOf(() => loadCommitted(SECOND, LABEL), "committed")]) {
      const line = oneLine(refusal, "repo", "accounts in the repo file");
      expect(line).toMatch(/\baccounts\b/);
      expect(line, "says where it goes").toContain("config.toml");
    }
  });

  it("p7: config, report and ci print one line for settings that do not load", async () => {
    const faults = [
      { text: `[agents.build]\nmodel = "${OPUS}"\n`, key: /agents\W+build\W+model\b/ },
      { text: "[fix]\nbrandnew = 1\n", key: /\bbrandnew\b/ },
      { text: "[agents.build\nmodel = \n", key: null },
    ];
    const commands = [["config"], ["report"], ["ci", "local", "--github", "none", "--here"]];
    for (const file of ["user", "repo"] as const) {
      for (const { text, key } of faults) {
        writeUser(file === "user" ? text : "");
        writeRepo(file === "repo" ? text : "");
        for (const args of commands) {
          const label = `${args[0]}, ${file} file: ${JSON.stringify(text)}`;
          const line = oneLine(await cirak(...args), file, label);
          expect(line, `says what is wrong: ${label}`).toMatch(/\.toml\S*\s+\S+/);
          if (key !== null) expect(line, label).toMatch(key);
        }
      }
    }
    expect(printed).toEqual([]);
  }, 60_000);

  it("p8: settings with only claude: and codex: models load as written and keep their T3 ids", () => {
    writeUser(
      `[agents.build]\nmodel = "claude:${OPUS}"\nbackup = "codex:gpt-6-sol"\neffort = "max"\nbudget = 3\n[agents.triage]\nmodel = "codex:gpt-6-luna"\n`,
    );
    const shared = `[agents.build]\nmodel = "codex:from-the-repo"\n[agents.plan]\nmodel = "codex:gpt-6-sol"\nbackup = "claude:${OPUS}"\neffort = "low"\nbudget = 0.5\n[agents.triage]\nbackup = "claude:claude-sonnet-5-6"\n`;
    writeRepo(shared);
    for (const { agents } of [load(work), loadCommitted(shared, LABEL)]) {
      expect(agents.build).toEqual({ model: `claude:${OPUS}`, backup: "codex:gpt-6-sol", effort: "max", budget: 3 });
      expect(agents.plan).toEqual({ model: "codex:gpt-6-sol", backup: `claude:${OPUS}`, effort: "low", budget: 0.5 });
      expect(agents.triage).toMatchObject({ model: "codex:gpt-6-luna", backup: "claude:claude-sonnet-5-6" });
      expect(agents.review).toEqual(defaults.agents.review);
      expect(targetOf(agents.build.model)).toEqual({ providerInstanceId: "claudeAgent", model: OPUS });
      expect(targetOf(agents.build.backup)).toEqual({ providerInstanceId: "codex", model: "gpt-6-sol" });
    }
  });
});
