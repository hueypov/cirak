import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { command } from "./command.ts";
import { failureLine } from "./failure.ts";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "command-accounts-"));
  vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  vi.spyOn(process, "cwd").mockReturnValue(dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const cirak = (...args: ReadonlyArray<string>): Promise<string | null> =>
  Effect.runPromise(
    (Command.runWith(command, { version: "0.0.0" })(args) as Effect.Effect<void, unknown, never>).pipe(
      Effect.as(null),
      Effect.catchCause((cause) => Effect.succeed(failureLine(cause))),
      Effect.provide(NodeServices.layer),
    ) as Effect.Effect<string | null>,
  );

it("ci --here still shows the whole cause of a failure that is not about the settings", async () => {
  mkdirSync(join(dir, ".github"));
  writeFileSync(join(dir, ".github", "workflows"), "a file where the folder should be");
  const said = await cirak("ci", "local", "--github", "none", "--here");
  expect(said).toContain("Unsafe workflow directory");
  expect(said).toMatch(/ci-settings\.ts:\d+/);
});
