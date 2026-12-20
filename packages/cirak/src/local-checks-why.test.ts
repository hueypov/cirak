import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Logger } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Config, defaults } from "./config.ts";
import { Forge, ForgeError, type Repo } from "./forge.ts";
import { checkHead, localAt, type LocalRun } from "./local-checks.ts";

const made: Array<string> = [];
const savedXdg = process.env.XDG_CONFIG_HOME;
afterEach(() => {
  vi.restoreAllMocks();
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const commitAll = (work: string, message: string) => {
  sh(work, "add", "-A");
  sh(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", message);
  return sh(work, "rev-parse", "HEAD");
};

/** A bare origin with main and PR #1 at `head`, and the owner's clone of it. */
const world = () => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-local-why-test-"));
  made.push(dir);
  const home = join(dir, "home");
  mkdirSync(home);
  process.env.XDG_CONFIG_HOME = home;
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  writeFileSync(join(work, "tracked"), "main\n");
  commitAll(work, "main");
  sh(work, "push", "-q", origin, "main");
  writeFileSync(join(work, "tracked"), "committed\n");
  const head = commitAll(work, "pr");
  sh(work, "push", "-q", origin, "HEAD:refs/pull/1/head");
  const clone = join(dir, "project");
  execFileSync("git", ["clone", "-q", origin, clone]);
  return { dir, clone, head };
};

const configOf = (over: Partial<Config>): Config => ({ ...defaults, install: [], within: 60, ...over });
const failingCopy = (clone: string) => {
  const hook = join(clone, ".git", "hooks", "post-checkout");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);
};

const repo: Repo = { owner: "acme", name: "web" };
const no = () => Effect.die("not used in this test");
type Forgery = { readonly prFails?: boolean; readonly refuse?: boolean; readonly head: string };
const fakeForge = (f: Forgery) =>
  Forge.of({
    canonical: (r: Repo) => Effect.succeed(r),
    defaultBranch: () => Effect.succeed("main"),
    openPr: no,
    prFor: no,
    issue: no,
    issues: no,
    comment: no,
    closeIssue: no,
    setLabel: no,
    pr: () =>
      f.prFails
        ? Effect.fail(new ForgeError({ operation: "pr", why: "GitHub failed (502)" }))
        : Effect.succeed({ url: "https://github.com/acme/web/pull/1", head: f.head, branch: "feature", state: "open" as const, merged: null }),
    login: no,
    reviews: no,
    checkRuns: no,
    githubChecks: no,
    merge: no,
    postStatus: () =>
      f.refuse ? Effect.fail(new ForgeError({ operation: "postStatus", why: "GitHub said 403: Resource not accessible by integration" })) : Effect.void,
  } as unknown as Forge["Service"]);

/** Runs checkHead and captures what came back and everything logged on the way, through Effect's logger or the console. */
const observe = async (root: string, pr: number, head: string, config: Config, forge: Forge["Service"]) => {
  const logs: Array<string> = [];
  const capture = Logger.make((options: { readonly message: unknown }) => {
    logs.push(String(options.message));
  });
  for (const method of ["log", "error", "warn", "info", "debug"] as const)
    vi.spyOn(console, method).mockImplementation((...args: Array<unknown>) => {
      logs.push(args.map(String).join(" "));
    });
  const value: unknown = await Effect.runPromise(
    (checkHead(root, repo, pr, head, config) as Effect.Effect<unknown, never, Forge>).pipe(
      Effect.provideService(Forge, forge),
      Effect.provide(Logger.layer([capture])),
    ) as Effect.Effect<unknown, never, never>,
  );
  vi.restoreAllMocks();
  return { value, logs };
};

/** The run inside whatever checkHead returns: the run itself, or a run returned beside something else. */
const runOf = (value: unknown): LocalRun => {
  const isRun = (v: unknown): v is LocalRun => typeof v === "object" && v !== null && Array.isArray((v as { results?: unknown }).results);
  if (isRun(value)) return value;
  if (typeof value === "object" && value !== null) for (const v of Object.values(value)) if (isRun(v)) return v;
  throw new Error(`no local run in ${JSON.stringify(value)}`);
};

/** Every text carried in the returned value beyond the head it was asked about. */
const texts = (value: unknown, head: string): Array<string> => {
  const out: Array<string> = [];
  const walk = (v: unknown, key: string | null) => {
    if (typeof v === "string") {
      if (v.trim() !== "" && v !== head && v !== "pending" && key !== "asked" && key !== "at") out.push(v);
      return;
    }
    if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (typeof v === "object" && v !== null) {
      const entries = Object.entries(v);
      if (v instanceof Error) entries.push(["message", v.message]);
      for (const [k, x] of entries) walk(x, k);
    }
  };
  walk(value, null);
  return out;
};

describe("a local run that ends without a verdict says why", () => {
  it("p1: a pending run from a failed copy, failed fetch, unstartable command, timeout or unreadable PR carries or reports its cause", async () => {
    const cases: ReadonlyArray<{ readonly label: string; readonly pr: number; readonly over: Partial<Config>; readonly brokenCopy?: boolean; readonly prFails?: boolean }> = [
      { label: "copy", pr: 1, over: { checks: [{ name: "ok", run: ["true"] }] }, brokenCopy: true },
      { label: "fetch", pr: 9, over: { checks: [{ name: "ok", run: ["true"] }] } },
      { label: "spawn", pr: 1, over: { checks: [{ name: "gone", run: ["/nonexistent/cirak-no-such-tool"] }] } },
      { label: "timeout", pr: 1, over: { checks: [{ name: "slow", run: ["sleep", "5"] }], within: 1 } },
      { label: "unreadable PR", pr: 1, over: { checks: [{ name: "ok", run: ["true"] }] }, prFails: true },
    ];
    const silent: Array<string> = [];
    for (const c of cases) {
      const w = world();
      if (c.brokenCopy) failingCopy(w.clone);
      const { value, logs } = await observe(w.clone, c.pr, w.head, configOf(c.over), fakeForge({ head: w.head, prFails: c.prFails === true }));
      expect(localAt([runOf(value)], w.head), c.label).toBe("pending");
      if (texts(value, w.head).length === 0 && logs.length === 0) silent.push(c.label);
    }
    expect(silent).toEqual([]);
  }, 60_000);

  it("p2: a refused cirak/checks post is reported and the verified verdict stays the same", async () => {
    const config = configOf({ checks: [{ name: "ok", run: ["true"] }] });
    const accepted = world();
    const delivered = await observe(accepted.clone, 1, accepted.head, config, fakeForge({ head: accepted.head }));
    const refused = world();
    const dropped = await observe(refused.clone, 1, refused.head, config, fakeForge({ head: refused.head, refuse: true }));

    const deliveredRun = runOf(delivered.value);
    const droppedRun = runOf(dropped.value);
    expect(deliveredRun.at).toBe(accepted.head);
    expect(localAt([deliveredRun], accepted.head)).toBe("green");
    expect(droppedRun.at).toBe(refused.head);
    expect(localAt([droppedRun], refused.head)).toBe("green");

    const usual = new Set(texts(delivered.value, accepted.head));
    const extra = texts(dropped.value, refused.head).filter((t) => !usual.has(t));
    const reported = extra.length > 0 || dropped.logs.length > delivered.logs.length;
    expect(reported).toBe(true);
  }, 60_000);
});
