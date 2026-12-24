import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { type Config, defaults, loadCommitted } from "./config.ts";
import { Forge, ForgeError, type Repo } from "./forge.ts";
import { checkHead, localAt, type LocalRun, runLocal } from "./local-checks.ts";

const made: Array<string> = [];
const saved = { TMPDIR: process.env.TMPDIR, PATH: process.env.PATH, XDG: process.env.XDG_CONFIG_HOME };
const restore = (key: string, value: string | undefined) => {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
};
afterEach(() => {
  restore("TMPDIR", saved.TMPDIR);
  restore("PATH", saved.PATH);
  restore("XDG_CONFIG_HOME", saved.XDG);
  made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const commitAll = (work: string, message: string) => {
  sh(work, "add", "-A");
  sh(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", message);
  return sh(work, "rev-parse", "HEAD");
};

/** A bare origin with main, PR #1 at `head`, a later commit `next` on a branch, and the owner's clone of it. */
const world = () => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-local-ci-test-"));
  made.push(dir);
  const home = join(dir, "home");
  mkdirSync(home);
  process.env.XDG_CONFIG_HOME = home;
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  writeFileSync(join(work, "tracked"), "main\n");
  const main = commitAll(work, "main");
  sh(work, "push", "-q", origin, "main");
  writeFileSync(join(work, "tracked"), "committed\n");
  const head = commitAll(work, "pr");
  sh(work, "push", "-q", origin, "HEAD:refs/pull/1/head");
  writeFileSync(join(work, "tracked"), "next\n");
  const next = commitAll(work, "next");
  sh(work, "push", "-q", origin, "HEAD:refs/heads/next");
  const clone = join(dir, "project");
  execFileSync("git", ["clone", "-q", origin, clone]);
  return { dir, origin, clone, main, head, next, log: join(dir, "log") };
};

const record = (log: string, word: string, code = 0) => ["sh", "-c", `echo ${word} >> '${log}'; exit ${code}`];
const lines = (log: string) => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
const configOf = (over: Partial<Config>): Config => ({ ...defaults, install: [], within: 60, ...over });
const worktrees = (clone: string) => sh(clone, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length;
const failingCopy = (clone: string) => {
  const hook = join(clone, ".git", "hooks", "post-checkout");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);
};

const repo: Repo = { owner: "acme", name: "web" };
type Posted = { readonly sha: string; readonly status: { readonly context: string; readonly state: string; readonly description: string } };
const no = () => Effect.die("not used in this test");
const fakeForge = (headNow: () => string, posted: Array<Posted>, refuse = false) =>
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
    pr: () => Effect.sync(() => ({ url: "https://github.com/acme/web/pull/1", head: headNow(), branch: "feature", state: "open", merged: null })),
    login: no,
    reviews: no,
    checkRuns: no,
    githubChecks: no,
    merge: no,
    postStatus: (_r: Repo, sha: string, status: Posted["status"]) =>
      refuse
        ? Effect.fail(new ForgeError({ operation: "postStatus", why: "403 Resource not accessible by integration" }))
        : Effect.sync(() => {
            posted.push({ sha, status });
          }),
  } as unknown as Forge["Service"]);

const viaForge = (root: string, head: string, config: Config, forge: Forge["Service"]): Promise<LocalRun> =>
  Effect.runPromise(checkHead(root, repo, 1, head, config).pipe(Effect.provideService(Forge, forge)) as Effect.Effect<LocalRun, never, never>);

describe("one local run at a PR head", () => {
  it("p4: each of two runs sees a fresh detached copy of exactly the committed files despite a dirty checkout", async () => {
    const w = world();
    writeFileSync(join(w.clone, "tracked"), "dirty\n");
    writeFileSync(join(w.clone, "dirty"), "uncommitted\n");
    const look = [
      "sh",
      "-c",
      [
        "test ! -e leftover",
        "test ! -e dirty",
        "grep -qx committed tracked",
        `test "$(git rev-parse HEAD)" = ${w.head}`,
        "! git symbolic-ref -q HEAD",
        'test -z "$(git status --porcelain --untracked-files=all)"',
        "touch leftover",
        `echo seen >> '${w.log}'`,
      ].join(" && "),
    ];
    const config = configOf({ checks: [{ name: "look", run: look }] });
    const first = await runLocal(w.clone, 1, w.head, config);
    const second = await runLocal(w.clone, 1, w.head, config);
    for (const run of [first, second]) {
      expect(run.at).toBe(w.head);
      expect(localAt([run], w.head)).toBe("green");
    }
    expect(lines(w.log)).toEqual(["seen", "seen"]);
  }, 60_000);

  it("p5: install runs first and then every check, even after the first check fails twice", async () => {
    const w = world();
    const config = configOf({
      install: record(w.log, "install"),
      checks: [
        { name: "one", run: record(w.log, "one", 1) },
        { name: "two", run: record(w.log, "two") },
        { name: "three", run: record(w.log, "three") },
      ],
    });
    const run = await runLocal(w.clone, 1, w.head, config);
    expect(lines(w.log)).toEqual(["install", "one", "install", "one", "two", "three"]);
    expect(localAt([run], w.head)).toBe("red");
  }, 60_000);

  it("p6: a failed install in a verified copy is red and starts no check", async () => {
    const w = world();
    const config = configOf({
      install: record(w.log, "install", 1),
      checks: [
        { name: "one", run: record(w.log, "one") },
        { name: "two", run: record(w.log, "two") },
      ],
    });
    const run = await runLocal(w.clone, 1, w.head, config);
    expect(lines(w.log)).toEqual(["install"]);
    expect(localAt([run], w.head)).toBe("red");
  }, 60_000);

  it("p7: no temporary checkout or registered worktree remains after success, failure, timeout or a failed copy", async () => {
    const cases: ReadonlyArray<{ readonly checks: Config["checks"]; readonly within: number; readonly brokenCopy: boolean }> = [
      { checks: [{ name: "ok", run: ["true"] }], within: 60, brokenCopy: false },
      { checks: [{ name: "bad", run: ["false"] }], within: 60, brokenCopy: false },
      { checks: [{ name: "slow", run: ["sleep", "5"] }], within: 1, brokenCopy: false },
      { checks: [{ name: "ok", run: ["true"] }], within: 60, brokenCopy: true },
    ];
    for (const c of cases) {
      const w = world();
      if (c.brokenCopy) failingCopy(w.clone);
      const temp = join(w.dir, "tmp");
      mkdirSync(temp);
      process.env.TMPDIR = temp;
      await runLocal(w.clone, 1, w.head, configOf({ checks: c.checks, within: c.within }));
      restore("TMPDIR", saved.TMPDIR);
      expect(readdirSync(temp)).toEqual([]);
      expect(worktrees(w.clone)).toBe(1);
    }
  }, 60_000);

  it("p8: a copy that changes commit or a PR head that moves during the run gives no commit a verified result", async () => {
    const moved = world();
    const copyMoves = configOf({ checks: [{ name: "wander", run: ["git", "checkout", "-q", "--detach", moved.next] }] });
    const posted: Array<Posted> = [];
    const first = await viaForge(moved.clone, moved.head, copyMoves, fakeForge(() => moved.head, posted));
    expect(first.at).toBeNull();
    expect(localAt([first], moved.head)).toBe("pending");
    expect(localAt([first], moved.next)).toBe("pending");

    const pushed = world();
    const marker = join(pushed.dir, "pushed");
    const headMoves = configOf({
      checks: [{ name: "push", run: ["sh", "-c", `git -C '${pushed.origin}' update-ref refs/pull/1/head ${pushed.next} && touch '${marker}'`] }],
    });
    const second = await viaForge(pushed.clone, pushed.head, headMoves, fakeForge(() => (existsSync(marker) ? pushed.next : pushed.head), posted));
    expect(existsSync(marker)).toBe(true);
    expect(second.at).toBeNull();
    expect(localAt([second], pushed.head)).toBe("pending");
    expect(localAt([second], pushed.next)).toBe("pending");
  }, 60_000);

  it("p9: a run with no copy, a command that cannot start or a timeout stays pending and posts no status", async () => {
    const cases: ReadonlyArray<{ readonly over: Partial<Config>; readonly brokenCopy: boolean }> = [
      { over: { checks: [{ name: "ok", run: ["true"] }] }, brokenCopy: true },
      { over: { checks: [{ name: "gone", run: ["/nonexistent/cirak-no-such-tool"] }] }, brokenCopy: false },
      { over: { install: ["/nonexistent/cirak-no-such-installer"], checks: [{ name: "ok", run: ["true"] }] }, brokenCopy: false },
      { over: { checks: [{ name: "slow", run: ["sleep", "5"] }], within: 1 }, brokenCopy: false },
    ];
    for (const c of cases) {
      const w = world();
      if (c.brokenCopy) failingCopy(w.clone);
      const posted: Array<Posted> = [];
      const run = await viaForge(w.clone, w.head, configOf(c.over), fakeForge(() => w.head, posted));
      expect(localAt([run], w.head)).toBe("pending");
      expect(posted).toEqual([]);
    }
  }, 60_000);

  it("p18: a verified pass or failure posts cirak/checks on that SHA with a short description free of output", async () => {
    const secret = "ghp_SECRETtoken1234567890";
    for (const [code, state] of [
      [0, "success"],
      [1, "failure"],
    ] as const) {
      const w = world();
      const posted: Array<Posted> = [];
      const config = configOf({ checks: [{ name: "leaky", run: ["sh", "-c", `echo token=${secret}; echo ${secret} >&2; exit ${code}`] }] });
      const run = await viaForge(w.clone, w.head, config, fakeForge(() => w.head, posted));
      expect(run.at).toBe(w.head);
      expect(posted).toHaveLength(1);
      const [only] = posted;
      expect(only!.sha).toBe(w.head);
      expect(only!.status.context).toBe("cirak/checks");
      expect(only!.status.state).toBe(state);
      expect(only!.status.description.length).toBeGreaterThan(0);
      expect(only!.status.description.length).toBeLessThanOrEqual(140);
      expect(only!.status.description).not.toContain(secret);
      expect(only!.status.description).not.toContain("token=");
    }
  }, 60_000);

  it("p19: a refused status post keeps the verified local verdict", async () => {
    const green = world();
    const okRun = await viaForge(green.clone, green.head, configOf({ checks: [{ name: "ok", run: ["true"] }] }), fakeForge(() => green.head, [], true));
    expect(okRun.at).toBe(green.head);
    expect(localAt([okRun], green.head)).toBe("green");

    const red = world();
    const badRun = await viaForge(red.clone, red.head, configOf({ checks: [{ name: "bad", run: ["false"] }] }), fakeForge(() => red.head, [], true));
    expect(badRun.at).toBe(red.head);
    expect(localAt([badRun], red.head)).toBe("red");
  }, 60_000);

  it("p25: the repo's gitleaks check scans the checkout, and a finding is scanned once more and makes the run red", async () => {
    const w = world();
    const toml = readFileSync(fileURLToPath(new URL("../../../.cirak.toml", import.meta.url)), "utf8");
    const repoChecks = loadCommitted(toml, ".cirak.toml").checks;
    const scans = repoChecks.filter((c) => c.name === "gitleaks");
    expect(scans).toHaveLength(1);
    const bin = join(w.dir, "bin");
    mkdirSync(bin);
    const fake = join(bin, "gitleaks");
    const scanLog = join(w.dir, "scans");
    writeFileSync(fake, `#!/bin/sh\necho "$*" >> '${scanLog}'\necho "Finding: REDACTED"\nexit 1\n`);
    chmodSync(fake, 0o755);
    process.env.PATH = `${bin}:${saved.PATH ?? ""}`;
    const run = await runLocal(w.clone, 1, w.head, configOf({ checks: scans }));
    expect(lines(scanLog)).toHaveLength(2);
    expect(localAt([run], w.head)).toBe("red");
  }, 60_000);
});
