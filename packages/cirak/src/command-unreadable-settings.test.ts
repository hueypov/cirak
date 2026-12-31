import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { command } from "./command.ts";
import { defaults } from "./config.ts";
import { failureLine } from "./failure.ts";

// `cirak config` and `cirak report` on settings that are wrong or cannot be read (issue #158).

let dir = "";
let repoSettings = "";
let ownSettings = "";
let printed: Array<string> = [];

beforeEach(() => {
  // The real path, since git answers with it and macOS links its temporary folder.
  dir = realpathSync(mkdtempSync(join(tmpdir(), "command-unreadable-")));
  const work = join(dir, "work");
  repoSettings = join(work, ".cirak.toml");
  ownSettings = join(dir, "config", "cirak", "config.toml");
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

/** Runs a real `cirak` command. Answers the text it failed with, as bin.ts prints it; null when it went through. */
const cirak = (...args: ReadonlyArray<string>): Promise<string | null> =>
  Effect.runPromise(
    (Command.runWith(command, { version: "0.0.0" })(args) as Effect.Effect<void, unknown, never>).pipe(
      Effect.as(null),
      Effect.catchCause((cause) => Effect.succeed(failureLine(cause))),
      Effect.provide(NodeServices.layer),
    ) as Effect.Effect<string | null>,
  );

/** Runs the command, which must fail with one line that starts with this file, and answers the line. */
const refusal = async (name: string, path: string): Promise<string> => {
  const line = await cirak(name);
  expect(line).not.toBeNull();
  expect(line!.trim()).not.toMatch(/[\r\n]/);
  expect(line!.startsWith(`cirak: ${path}: `), line!).toBe(true);
  expect(printed).toEqual([]);
  return line!;
};

describe.each(["config", "report"])("cirak %s", (name) => {
  it("p1: a folder at the path of .cirak.toml is one line that names the path", async () => {
    mkdirSync(repoSettings);
    expect(await refusal(name, repoSettings)).toContain("directory");
  });

  // Root can read any file.
  it.skipIf(process.getuid?.() === 0)("p2: a .cirak.toml without read permission is one line that says so", async () => {
    writeFileSync(repoSettings, "");
    chmodSync(repoSettings, 0o000);
    try {
      expect(await refusal(name, repoSettings)).toContain("permission denied");
    } finally {
      chmodSync(repoSettings, 0o600);
    }
  });

  it("p3: a person's own settings file that cannot be read is one line that names that file", async () => {
    writeFileSync(repoSettings, "");
    mkdirSync(ownSettings, { recursive: true });
    expect(await refusal(name, ownSettings)).not.toContain(repoSettings);
  });

  it("p4: a key çırak does not know is one line that names the file and the key", async () => {
    writeFileSync(repoSettings, "[fix]\nbrandnew = 1\n");
    expect(await refusal(name, repoSettings)).toContain("brandnew");
  });
});

it("p5: cirak config prints the defaults when there is no settings file at all", async () => {
  expect(await cirak("config")).toBeNull();
  expect(printed).toHaveLength(1);
  expect(JSON.parse(printed[0]!)).toEqual({ ...defaults, files: [] });
});
