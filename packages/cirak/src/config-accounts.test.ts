import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigError, loadCommitted, targetOf, userFile } from "./config.ts";

const LABEL = "acme/web@main:.cirak.toml";
let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "config-accounts-"));
  mkdirSync(join(dir, "cirak"));
  vi.stubEnv("XDG_CONFIG_HOME", dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const withUser = (text: string, repo: string | null = null) => {
  writeFileSync(userFile(), text);
  return loadCommitted(repo, LABEL);
};
const refusal = (user: string, repo: string | null = null): string => {
  try {
    withUser(user, repo);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  throw new Error("not refused");
};

describe("settings errors", () => {
  it("say the file, the key and what is wrong", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["[fix]\nbrandnew = 1\n", "[fix] brandnew: is not a key çırak knows"],
      ["brandnew = 1\n", "[brandnew]: is not a key çırak knows"],
      ['[[checks.run]]\nname = ""\nrun = ["a"]\n', "[checks] run[0].name: Expected a value with a length of at least 1"],
      ["[agents.build\n", "Invalid TOML document: illegal character in key (line 1, column 14)"],
      [
        '[agents.build]\nmodel = "opus"\n',
        '[agents.build] model: must be written <claude, codex or an account>:<model>. Example: model = "codex:gpt-6-luna"',
      ],
    ];
    for (const [text, said] of cases) expect(refusal("", text)).toBe(`${LABEL}: ${said}`);
  });

  it("say where the fix is (#202)", () => {
    const fixIn = (user: string, repo: string | null = null) => {
      try {
        withUser(user, repo);
      } catch (error) {
        return (error as ConfigError).fixIn;
      }
      throw new Error("not refused");
    };
    const second = '[agents.review]\nmodel = "second:claude-opus-5-5"\n';
    const lacksKeys = '[accounts.second]\nprovider = "claude"\n';
    const newer = "[cirak]\nminimum = 999\n";
    // The repo's file uses an account this machine lacks: either file can be changed.
    expect(fixIn("", second)).toBe("account");
    expect(fixIn(lacksKeys, second)).toBe("user");
    expect(fixIn(second)).toBe("user");
    expect(fixIn(`[accounts.claude]\nprovider = "claude"\n`)).toBe("user");
    expect(fixIn("", lacksKeys)).toBe("repo");
    expect(fixIn("", newer)).toBe("cirak");
    expect(fixIn(newer)).toBe("cirak");
  });

  it("stay on one line when a key holds a line break", () => {
    expect(refusal('[fix]\n"a\\nb" = 1\n')).toBe(`${userFile()}: [fix] a b: is not a key çırak knows`);
  });
});

describe("accounts", () => {
  it("keep a full path, expand ~/, and give null for what is left out", () => {
    const { accounts } = withUser(
      '[accounts.a_1]\nprovider = "codex"\nconfig_dir = "/logins/a"\n[accounts.b-2]\nprovider = "claude"\nconfig_dir = "~/b"\n[accounts.c]\nt3 = "cursor"\n',
    );
    expect(accounts).toEqual({
      a_1: { provider: "codex", t3: null, configDir: "/logins/a" },
      "b-2": { provider: "claude", t3: null, configDir: join(homedir(), "b") },
      c: { provider: null, t3: "cursor", configDir: null },
    });
  });

  it("are refused with a name no model can use, or a key that does not fit, with an example", () => {
    expect(refusal('[accounts."a b"]\nt3 = "x"\n')).toContain('[accounts."a b"]: a name holds only');
    expect(refusal('[accounts.a]\nprovider = "gemini"\n')).toMatch(/\[accounts\.a\] provider: .*Example: .*provider = "claude"$/);
    expect(refusal('[accounts.a]\nfolder = "x"\n')).toMatch(/\[accounts\.a\] folder: .*Example: .*config_dir = /);
  });

  it("names what a step misses with lines that fit the account's program", () => {
    expect(refusal('[accounts.work]\nprovider = "codex"\n[agents.plan]\nmodel = "work:gpt-6-sol"\n')).toBe(
      `${userFile()}: [agents.plan] model "work:gpt-6-sol" needs config_dir on its account. Add to [accounts.work] in ${userFile()}, for example: config_dir = "~/.codex-work"`,
    );
  });

  const t3Example = (name: string, provider: string | null): string => {
    const account = provider === null ? "" : `provider = "${provider}"\n`;
    const said = refusal(`[accounts.${name}]\n${account}[agents.build]\nmodel = "${name}:m"\n`);
    const start = `${userFile()}: [agents.build] model "${name}:m" needs t3 on its account. Add to [accounts.${name}] in ${userFile()}, for example: `;
    expect(said.startsWith(start)).toBe(true);
    return said.slice(start.length);
  };

  it.each([null, "codex"])("shows cursor as its own T3 id when the provider is %s", (provider) => {
    expect(t3Example("cursor", provider)).toBe('t3 = "cursor"');
  });

  it.each([
    ["claudeAgent_second", null],
    ["claudeAgent_second", "claude"],
    ["claudeAgent", null],
    ["codex_work", "codex"],
  ])("shows %s, already a T3 id, as it is when the provider is %s", (name, provider) => {
    expect(t3Example(name, provider)).toBe(`t3 = "${name}"`);
  });

  it.each([
    ["second", null, "claudeAgent_second"],
    ["second", "claude", "claudeAgent_second"],
    ["work", "codex", "codex_work"],
    ["cursor", "claude", "claudeAgent_cursor"],
  ])("puts the login's T3 name before %s when the provider is %s", (name, provider, id) => {
    expect(t3Example(name, provider)).toBe(`t3 = "${id}"`);
  });

  it("does not take a built-in object key for an account", () => {
    expect(refusal('[agents.build]\nmodel = "constructor:x"\n')).toContain("names no account");
  });
});

describe("targetOf", () => {
  it("uses the account's T3 id, and knows claude and codex with no accounts", () => {
    const accounts = { second: { provider: null, t3: "claudeAgent_second", configDir: null } };
    expect(targetOf("second:m", accounts)).toEqual({ providerInstanceId: "claudeAgent_second", model: "m" });
    expect(targetOf("claude:m", accounts)).toEqual({ providerInstanceId: "claudeAgent", model: "m" });
    expect(targetOf("codex:m")).toEqual({ providerInstanceId: "codex", model: "m" });
  });
});
