import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A repo's `[cirak] minimum` (issue #150). The commands, git and the store are real; GitHub is a stand-in that keeps
// the issue's assignees, and origin is a bare folder on this machine.

const ME = "ada-signed-in";
const ISSUE = 150;
const hub = vi.hoisted(() => ({ assignees: [] as Array<string> }));

vi.mock("./forge.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./forge.ts")>();
  const { Effect: E, Layer } = await import("effect");
  const fake = {
    canonical: (r: unknown) => E.succeed(r),
    login: () => E.succeed(ME),
    assignees: () => E.sync(() => [...hub.assignees]),
    assign: (_repo: unknown, _n: number, login: string) => E.sync(() => void hub.assignees.push(login)),
    unassign: () => E.die("not used in this test"),
  };
  return { ...actual, layer: Layer.succeed(actual.Forge, fake as never) };
});

import { command } from "./command.ts";
import { CIRAK_VERSION, ConfigError, defaults, load, loadCommitted, rulesOf } from "./config.ts";
import { failureLine } from "./failure.ts";
import * as StoreLive from "./store.ts";

const repo = { owner: "acme", name: "web" };
const NEWER = CIRAK_VERSION + 1;
const LABEL = "acme/web@main:.cirak.toml";

let dir = "";
let work = "";
let printed: Array<string> = [];

const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-C", work, ...args], { stdio: "ignore" });

/** Commits this `.cirak.toml` on the default branch of origin. */
const commitSettings = (text: string) => {
  writeFileSync(join(work, ".cirak.toml"), text);
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "settings");
  git("push", "-q", "origin", "main");
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-minimum-"));
  work = join(dir, "work");
  vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
  vi.stubEnv("CIRAK_HOME", join(dir, "home"));
  // The origin's path names github.com/acme/web, so the folder reads as that repo.
  const origin = join(dir, "github.com", "acme", "web.git");
  mkdirSync(join(dir, "github.com", "acme"), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  git("remote", "add", "origin", origin);
  hub.assignees = [];
  printed = [];
  vi.spyOn(process, "cwd").mockReturnValue(work);
  vi.spyOn(console, "log").mockImplementation((line: unknown) => void printed.push(String(line)));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** Runs a real `cirak` command. Answers the line it was refused with, as bin.ts prints it; null when it went through. */
const cirak = (...args: ReadonlyArray<string>): Promise<string | null> =>
  Effect.runPromise(
    (Command.runWith(command, { version: "0.0.0" })(args) as Effect.Effect<void, unknown, never>).pipe(
      Effect.as(null),
      Effect.catchCause((cause) => Effect.succeed(failureLine(cause))),
      Effect.provide(NodeServices.layer),
    ) as Effect.Effect<string | null>,
  );

const inStore = <A>(use: (store: StoreLive.Store["Service"]) => Effect.Effect<A, unknown>): Promise<A> =>
  Effect.runPromise(StoreLive.Store.pipe(Effect.flatMap(use), Effect.provide(StoreLive.layer)) as Effect.Effect<A>);
const holder = async () => (await inStore((store) => store.lease(repo, ISSUE))).lease?.holder ?? null;
const steps = () => inStore((store) => store.history(repo, ISSUE));

const expectRefusal = (line: string | null) => {
  expect(line).not.toBeNull();
  expect(line!.trim()).not.toMatch(/[\r\n]/);
  expect(line).toContain(LABEL);
  expect(line).toContain(`needs çırak version ${NEWER} or newer`);
  expect(line).toContain(`this one is ${CIRAK_VERSION}.`);
  expect(line).toContain("`git pull` and `pnpm install`");
};

describe("[cirak] minimum", () => {
  it("p1: a start by an older çırak is refused in one line, and claims, holds and prints nothing", async () => {
    commitSettings(`[cirak]\nminimum = ${NEWER}\n`);
    expectRefusal(await cirak("operator", "--issue", String(ISSUE)));
    expect(hub.assignees).toEqual([]);
    expect(await holder()).toBeNull();
    expect(printed).toEqual([]);
  }, 60_000);

  it("p2: a lane with steps is refused at its next command once the minimum is raised, and keeps its steps", async () => {
    commitSettings("");
    const rules = rulesOf(defaults);
    await inStore((store) =>
      store.read(repo, ISSUE, rules).pipe(
        Effect.flatMap((kept) => store.append(repo, ISSUE, kept, { _tag: "Triaged", doneWhen: ["posts once"] }, rules)),
      ),
    );
    const before = await steps();
    expect(before).toHaveLength(1);
    commitSettings(`[cirak]\nminimum = ${NEWER}\n`);
    expectRefusal(await cirak("next", "--issue", String(ISSUE)));
    expect(await steps()).toEqual(before);
    expect(printed).toEqual([]);
  }, 60_000);

  it("p3: a start by a çırak of exactly the minimum version claims the issue, holds the lane and prints the task", async () => {
    commitSettings(`[cirak]\nminimum = ${CIRAK_VERSION}\n`);
    expect(await cirak("operator", "--issue", String(ISSUE))).toBeNull();
    expect(hub.assignees).toEqual([ME]);
    const id = await holder();
    expect(id).not.toBeNull();
    expect(printed).toHaveLength(1);
    expect((JSON.parse(printed[0]!) as { task: string }).task).toContain(id);
  }, 60_000);

  it("p4: names the needed version, not the key, when the settings also hold keys this çırak does not know", () => {
    for (const text of [
      `[cirak]\nminimum = ${NEWER}\n[brandnew]\nkey = 1\n`,
      `[cirak]\nminimum = ${NEWER}\nbrandnew = 1\n`,
      `[cirak]\nminimum = ${NEWER}\n[fix]\nbrandnew = 1\n`,
    ]) {
      let line: string | null = null;
      try {
        loadCommitted(text, LABEL);
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        line = (error as Error).message;
      }
      expectRefusal(line);
      expect(line, text).not.toContain("brandnew");
    }
  });

  it("p5: refuses a minimum that is not a whole number of 1 or more, naming the file and the key", () => {
    for (const bad of ["0", "-1", "1.5", `${NEWER}.5`, '"2"']) {
      const text = `[cirak]\nminimum = ${bad}\n`;
      expect(() => loadCommitted(text, LABEL), bad).toThrow(ConfigError);
      expect(() => loadCommitted(text, LABEL), bad).toThrow(LABEL);
      expect(() => loadCommitted(text, LABEL), bad).toThrow(/minimum/);
    }
  });

  it("adds nothing to the settings the rest of the code reads", () => {
    writeFileSync(join(work, ".cirak.toml"), `[cirak]\nminimum = ${CIRAK_VERSION}\n`);
    expect(load(work)).toEqual({ ...defaults, files: [join(work, ".cirak.toml")] });
  });
});
