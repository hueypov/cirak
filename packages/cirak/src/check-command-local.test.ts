import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { afterEach, describe, expect, it, vi } from "vitest";

/** What the fake GitHub saw and answers: the PR's head, and every status posted. */
const state = vi.hoisted(() => ({
  head: "",
  posted: [] as Array<{ readonly sha: string; readonly status: { readonly context: string; readonly state: string; readonly description: string } }>,
}));

vi.mock("./forge.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./forge.ts")>();
  const { Effect: E, Layer } = await import("effect");
  const no = () => E.die("not used in this test");
  const fake = actual.Forge.of({
    canonical: (r: { owner: string; name: string }) => E.succeed(r),
    defaultBranch: () => E.succeed("main"),
    openPr: no,
    prFor: no,
    issue: no,
    issues: no,
    comment: no,
    closeIssue: no,
    setLabel: no,
    pr: () => E.sync(() => ({ url: "https://github.com/acme/web/pull/7", head: state.head, branch: "by-hand", state: "open" as const, merged: null })),
    login: no,
    reviews: no,
    checkRuns: no,
    githubChecks: no,
    merge: no,
    postStatus: (_repo: unknown, sha: string, status: (typeof state.posted)[number]["status"]) =>
      E.sync(() => {
        state.posted.push({ sha, status });
      }),
  } as unknown as InstanceType<typeof actual.Forge>);
  return { ...actual, layer: Layer.succeed(actual.Forge, fake as never) };
});

import { command } from "./command.ts";

const made: Array<string> = [];
const savedXdg = process.env.XDG_CONFIG_HOME;
afterEach(() => {
  vi.restoreAllMocks();
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  state.posted.splice(0);
  made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const commitAll = (work: string, message: string) => {
  sh(work, "add", "-A");
  sh(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", message);
  return sh(work, "rev-parse", "HEAD");
};

/**
 * A bare origin whose path names github.com/acme/web, so the folder reads as that repo. main commits a local-mode
 * .cirak.toml with one recording check. Hand-opened PR #7 sits at `head`; the owner's clone is the working folder.
 */
const world = () => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-check-cmd-test-"));
  made.push(dir);
  const home = join(dir, "home");
  mkdirSync(home);
  process.env.XDG_CONFIG_HOME = home;
  const log = join(dir, "ran");
  const origin = join(dir, "github.com", "acme", "web.git");
  mkdirSync(join(dir, "github.com", "acme"), { recursive: true });
  const work = join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  writeFileSync(
    join(work, ".cirak.toml"),
    ["[checks]", 'github = "none"', "within = 60", `run = [{ name = "where", run = ["sh", "-c", "git rev-parse HEAD >> '${log}'"] }]`, ""].join("\n"),
  );
  writeFileSync(join(work, "tracked"), "main\n");
  commitAll(work, "main");
  sh(work, "push", "-q", origin, "main");
  writeFileSync(join(work, "tracked"), "by hand\n");
  const head = commitAll(work, "hand-opened change");
  sh(work, "push", "-q", origin, "HEAD:refs/pull/7/head");
  const clone = join(dir, "project");
  execFileSync("git", ["clone", "-q", origin, clone]);
  return { clone, head, log };
};

describe("cirak check --pr N in local mode", () => {
  it("p3: runs the verified local checks at the hand-opened PR's head and posts cirak/checks there", async () => {
    const w = world();
    state.head = w.head;
    vi.spyOn(process, "cwd").mockReturnValue(w.clone);
    vi.spyOn(console, "log").mockImplementation(() => {});
    await Effect.runPromise(
      (Command.runWith(command, { version: "0.0.0" })(["check", "--pr", "7"]) as Effect.Effect<void, unknown, never>).pipe(
        Effect.provide(NodeServices.layer),
      ) as Effect.Effect<void, unknown, never>,
    );
    const ran = existsSync(w.log) ? readFileSync(w.log, "utf8").split("\n").filter(Boolean) : [];
    expect(ran).toEqual([w.head]);
    expect(state.posted).toHaveLength(1);
    expect(state.posted[0]!.sha).toBe(w.head);
    expect(state.posted[0]!.status.context).toBe("cirak/checks");
    expect(state.posted[0]!.status.state).toBe("success");
  }, 60_000);
});
