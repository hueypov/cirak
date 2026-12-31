import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type OpenedPr = {
  readonly repo: { readonly owner: string; readonly name: string };
  readonly pr: { readonly title: string; readonly head: string; readonly base: string; readonly body: string };
};

/** The fake GitHub: whether a login exists, what it refuses, and every PR it opened. */
const state = vi.hoisted(() => ({
  login: true,
  refusal: null as string | null,
  prs: [] as Array<OpenedPr>,
}));

vi.mock("./forge.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./forge.ts")>();
  const { Effect: E, Layer } = await import("effect");
  const no = () => E.die("not used in this test");
  const fake = {
    canonical: (r: OpenedPr["repo"]) => E.succeed(r),
    defaultBranch: () => E.succeed("trunk"),
    openPr: (repo: OpenedPr["repo"], pr: OpenedPr["pr"]) =>
      E.suspend(() => {
        if (state.refusal !== null) return E.fail(new actual.ForgeError({ operation: "openPr", why: state.refusal }));
        state.prs.push({ repo, pr });
        return E.succeed(40 + state.prs.length);
      }),
    prFor: no,
    issue: no,
    issues: no,
    comment: no,
    closeIssue: no,
    setLabel: no,
    pr: no,
    login: no,
    reviews: no,
    checkRuns: no,
    merge: no,
  };
  // As the real layer does, building this one needs a login.
  const built = E.suspend(() => (state.login ? E.succeed(fake as never) : E.die(new Error("no GitHub login"))));
  return { ...actual, layer: Layer.effect(actual.Forge, built) };
});

import { command } from "./command.ts";
import { load, loadCommitted } from "./config.ts";
import { type Template, templateOf } from "./git-template.ts";
import { workspace } from "./local.ts";

const ENV = ["CIRAK_HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"] as const;
const saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
const made: Array<string> = [];

beforeEach(() => {
  state.login = true;
  state.refusal = null;
  state.prs.splice(0);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

/** What git printed, byte for byte. */
const raw = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const sh = (cwd: string, ...args: ReadonlyArray<string>) => raw(cwd, ...args).trim();
const lines = (text: string) => text.split("\n").filter(Boolean);

const SETTINGS = `# the owner's notes stay
[git]
prefix = "cirak/"

[checks]
within = 900 # seconds

[[checks.run]]
name = "typecheck"
run = ["pnpm", "typecheck"]

[mutation]
on = false
`;
const PARKED_SETTINGS = SETTINGS.replace("[checks]\n", '[checks]\ngithub = "none"\n');

const MANAGED: Readonly<Record<string, string>> = {
  "check.yaml": "# cirak: managed\nname: check\non: pull_request\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo check-job\n",
  // Trailing spaces on purpose: the bytes must come through as they are.
  "secrets.yaml": "# cirak: managed\nname: secrets\non: pull_request\njobs:\n  scan:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo secrets-job   \n",
};
const UNRELATED: Readonly<Record<string, string>> = {
  "mutation.yaml": "name: mutation\non: pull_request\n",
  "text-rules.yaml": "name: text-rules\non: pull_request\n",
  "deploy.yml": "name: deploy\non: push\n",
};
/** The managed workflows on GitHub now: one changed after the owner's clone was made. */
const LATEST: Readonly<Record<string, string>> = { ...MANAGED, "check.yaml": `${MANAGED["check.yaml"]}      - run: echo added-after-the-clone\n` };

/** Where the default branch starts: checks on GitHub, or already local with the managed workflows parked. */
type Start = "hosted" | "parked";

const put = (root: string, files: Readonly<Record<string, string>>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
};
const under = (folder: string, files: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(files).map(([name, text]) => [`${folder}/${name}`, text]));

const treeOf = (start: Start, managed: Readonly<Record<string, string>>): Record<string, string> => ({
  ".gitignore": "node_modules/\n.cirak/\n",
  ".cirak.toml": start === "parked" ? PARKED_SETTINGS : SETTINGS,
  "src.txt": "one\n",
  ...under(".github/workflows", UNRELATED),
  ...under(start === "parked" ? ".cirak/workflows" : ".github/workflows", managed),
});

const commitAll = (at: string, message: string) => {
  sh(at, "add", "-A", "-f", ".");
  sh(at, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", message);
};

const placesIn = (dir: string) => ({ dir, origin: join(dir, "github.com", "acme", "web.git"), clone: join(dir, "project") });

/**
 * In `dir`: a bare origin whose path reads as github.com/acme/web, its default branch `trunk` one commit ahead of the
 * owner's clone. The clone is on a side branch with one staged edit, one unstaged edit to .cirak.toml and one untracked
 * file. `late`: more files in the commit the clone does not have.
 */
const build = (dir: string, start: Start, late: Readonly<Record<string, string>> = {}): void => {
  const { origin, clone } = placesIn(dir);
  mkdirSync(dirname(origin), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "trunk", origin]);
  const seed = join(dir, "seed");
  execFileSync("git", ["init", "-q", "-b", "trunk", seed]);
  put(seed, treeOf(start, MANAGED));
  commitAll(seed, "start");
  sh(seed, "push", "-q", origin, "trunk");

  execFileSync("git", ["clone", "-q", origin, clone]);
  sh(clone, "config", "user.email", "owner@example.com");
  sh(clone, "config", "user.name", "owner");
  sh(clone, "checkout", "-q", "-b", "side");
  writeFileSync(join(clone, "src.txt"), "one\nstaged by the owner\n");
  sh(clone, "add", "src.txt");
  writeFileSync(join(clone, ".cirak.toml"), `${readFileSync(join(clone, ".cirak.toml"), "utf8")}# not committed yet\n`);
  writeFileSync(join(clone, "notes.txt"), "untracked\n");

  put(seed, { ...treeOf(start, LATEST), "later.txt": "landed after the clone\n", ...late });
  commitAll(seed, "landed after the clone");
  sh(seed, "push", "-q", origin, "trunk");
};

const templates: Readonly<Record<Start, Template>> = {
  hosted: templateOf((dir) => build(dir, "hosted")),
  parked: templateOf((dir) => build(dir, "parked")),
};
afterAll(() => Object.values(templates).forEach((template) => template.drop()));

/** The test's own copy of what `build` makes, with its own çırak home and settings. With `late` it is built here. */
const world = (start: Start, late?: Readonly<Record<string, string>>) => {
  const dir = mkdtempSync(join(tmpdir(), "cirak-ci-pr-test-"));
  made.push(dir);
  process.env.CIRAK_HOME = join(dir, "cirak-home");
  process.env.XDG_CONFIG_HOME = join(dir, "xdg");
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  if (late === undefined) templates[start].copyTo(dir);
  else build(dir, start, late);
  return placesIn(dir);
};

/** Every file under root but .git, by path, with its bytes. */
const snapshot = (root: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (relative(root, path) === ".git") continue;
      if (statSync(path).isDirectory()) walk(path);
      else out[relative(root, path)] = readFileSync(path).toString("base64");
    }
  };
  walk(root);
  return out;
};

/** The owner's folder: its branch, every local branch with its commit, what is staged, and every file. */
const ownerState = (root: string) => ({
  branch: sh(root, "symbolic-ref", "HEAD"),
  branches: lines(raw(root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads")),
  staged: lines(raw(root, "ls-files", "--stage")),
  files: snapshot(root),
});

const refsOf = (origin: string) => lines(raw(origin, "for-each-ref", "--format=%(refname) %(objectname)"));
/** The branches on GitHub besides the default one. */
const newBranches = (origin: string) =>
  lines(raw(origin, "for-each-ref", "--format=%(refname)", "refs/heads"))
    .map((ref) => ref.slice("refs/heads/".length))
    .filter((name) => name !== "trunk");
const filesIn = (repo: string, commit: string) => lines(raw(repo, "ls-tree", "-r", "--name-only", commit));

const expectNoSeparateFolder = (clone: string) => {
  const work = join(process.env.CIRAK_HOME!, "work");
  expect(existsSync(work) ? readdirSync(work) : []).toEqual([]);
  expect(lines(raw(clone, "worktree", "list", "--porcelain")).filter((line) => line.startsWith("worktree "))).toHaveLength(1);
};

type Ended = { readonly ok: boolean; readonly message: string; readonly printed: string };

/** Runs `cirak <args>` as if typed in `cwd`. A crash that is not a plain failure rejects, and so fails the test. */
const cirak = async (cwd: string, ...args: ReadonlyArray<string>): Promise<Ended> => {
  const printed: Array<string> = [];
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  vi.spyOn(console, "log").mockImplementation((...said: Array<unknown>) => {
    printed.push(said.map(String).join(" "));
  });
  const run = Command.runWith(command, { version: "0.0.0" })([...args]) as Effect.Effect<void, unknown, never>;
  const ended = await Effect.runPromise(
    run.pipe(
      Effect.match({
        onFailure: (e) => ({ ok: false, message: e instanceof Error ? e.message : String(e) }),
        onSuccess: () => ({ ok: true, message: "" }),
      }),
      Effect.provide(NodeServices.layer),
    ) as Effect.Effect<{ ok: boolean; message: string }, never, never>,
  );
  return { ...ended, printed: printed.join("\n") };
};

/** Both commands, each with the default branch it has something to change on. */
const BOTH: ReadonlyArray<{ readonly start: Start; readonly args: ReadonlyArray<string> }> = [
  { start: "hosted", args: ["ci", "local", "--github", "none"] },
  { start: "parked", args: ["ci", "hosted"] },
];

describe("cirak ci opens a PR with the switch", () => {
  it("p1: local --github none pushes one commit on GitHub's latest that only sets checks.github and parks the managed workflows", async () => {
    const w = world("hosted");
    const tip = sh(w.origin, "rev-parse", "trunk");
    expect(sh(w.clone, "rev-parse", "HEAD")).not.toBe(tip);

    const ended = await cirak(w.clone, "ci", "local", "--github", "none");
    expect(ended).toMatchObject({ ok: true });

    const branches = newBranches(w.origin);
    expect(branches).toHaveLength(1);
    const branch = branches[0]!;
    expect(sh(w.origin, "rev-parse", "trunk")).toBe(tip);
    expect(sh(w.origin, "rev-parse", `${branch}^`)).toBe(tip);
    expect(sh(w.origin, "rev-list", "--count", `trunk..${branch}`)).toBe("1");

    expect(lines(raw(w.origin, "diff", "--no-renames", "--name-status", "trunk", branch)).sort()).toEqual(
      [
        "M\t.cirak.toml",
        ...Object.keys(MANAGED).flatMap((name) => [`D\t.github/workflows/${name}`, `A\t.cirak/workflows/${name}`]),
      ].sort(),
    );
    const settings = raw(w.origin, "show", `${branch}:.cirak.toml`);
    expect(loadCommitted(settings, "the new branch").github).toBe("none");
    // Without the one new setting, the file is the one on the default branch, comments and all.
    expect(settings.split("\n").filter((line) => !/^\s*github\s*=/.test(line)).join("\n")).toBe(SETTINGS);
    for (const [name, text] of Object.entries(LATEST)) expect(raw(w.origin, "show", `${branch}:.cirak/workflows/${name}`)).toBe(text);
  }, 60_000);

  it("p2: hosted pushes a branch without checks.github and with the managed workflows back byte for byte", async () => {
    const w = world("parked");
    const ended = await cirak(w.clone, "ci", "hosted");
    expect(ended).toMatchObject({ ok: true });

    const branches = newBranches(w.origin);
    expect(branches).toHaveLength(1);
    const branch = branches[0]!;
    const settings = raw(w.origin, "show", `${branch}:.cirak.toml`);
    expect(loadCommitted(settings, "the new branch").github).toBeNull();
    expect(settings).not.toMatch(/^\s*github\s*=/m);
    for (const [name, text] of Object.entries(LATEST)) expect(raw(w.origin, "show", `${branch}:.github/workflows/${name}`)).toBe(text);
    // Back means moved: no parked copy stays behind.
    expect(filesIn(w.origin, branch).filter((path) => path.startsWith(".cirak/workflows/"))).toEqual([]);
  }, 60_000);

  it("p3: each command opens one PR from its pushed branch into the default branch and prints its link", async () => {
    for (const { start, args } of BOTH) {
      state.prs.splice(0);
      const w = world(start);
      const ended = await cirak(w.clone, ...args);
      expect(ended).toMatchObject({ ok: true });
      const branches = newBranches(w.origin);
      expect(branches).toHaveLength(1);
      expect(state.prs).toHaveLength(1);
      expect(state.prs[0]!.repo).toMatchObject({ owner: "acme", name: "web" });
      expect(state.prs[0]!.pr).toMatchObject({ head: branches[0], base: "trunk" });
      expect(ended.printed).toMatch(/https:\/\/github\.com\/acme\/web\/pull\/41(?!\d)/);
    }
  }, 60_000);

  it("#137 p5: run inside an agent's copy, each command pushes its branch and opens its PR", async () => {
    for (const { start, args } of BOTH) {
      state.prs.splice(0);
      const w = world(start);
      const copy = workspace(w.clone, { owner: "acme", name: "web" }, 1, "Build", { _tag: "Default" });
      expect(await cirak(copy, ...args)).toMatchObject({ ok: true, message: "" });
      const branches = newBranches(w.origin);
      expect(branches).toHaveLength(1);
      expect(state.prs.map((opened) => opened.pr.head)).toEqual(branches);
    }
  }, 60_000);

  it("p4: the owner's folder, with its staged, unstaged and untracked edits, is the same after local, a merge, and hosted", async () => {
    const w = world("hosted");
    const before = ownerState(w.clone);

    expect(await cirak(w.clone, "ci", "local", "--github", "none")).toMatchObject({ ok: true });
    expect(state.prs).toHaveLength(1);
    expect(ownerState(w.clone)).toEqual(before);

    // The first PR merges on GitHub, so the second command has something to switch back.
    sh(w.origin, "update-ref", "refs/heads/trunk", `refs/heads/${state.prs[0]!.pr.head}`);
    expect(await cirak(w.clone, "ci", "hosted")).toMatchObject({ ok: true });
    expect(state.prs).toHaveLength(2);
    expect(newBranches(w.origin)).toHaveLength(2);
    expect(ownerState(w.clone)).toEqual(before);
  }, 60_000);

  it("p5: once the PR is open the separate folder is gone from disk and from git's worktree list", async () => {
    for (const { start, args } of BOTH) {
      state.prs.splice(0);
      const w = world(start);
      await cirak(w.clone, ...args);
      expect(state.prs).toHaveLength(1);
      expectNoSeparateFolder(w.clone);
    }
  }, 60_000);

  it("p6: a refused push fails with the remote's words, opens no PR and leaves nothing behind", async () => {
    const words = ["refusing to let this login change .github/workflows/check.yaml", "ask for the workflow scope first"];
    for (const { start, args } of BOTH) {
      const w = world(start);
      const hook = join(w.origin, "hooks", "pre-receive");
      mkdirSync(dirname(hook), { recursive: true });
      writeFileSync(hook, `#!/bin/sh\n${words.map((line) => `echo '${line}' >&2`).join("\n")}\nexit 1\n`);
      chmodSync(hook, 0o755);
      const before = ownerState(w.clone);
      const github = refsOf(w.origin);

      const ended = await cirak(w.clone, ...args);
      expect(ended.ok).toBe(false);
      expect(ended.message).toMatch(/push/i);
      for (const line of words) expect(ended.message).toContain(line);
      expect(state.prs).toEqual([]);
      expect(refsOf(w.origin)).toEqual(github);
      expectNoSeparateFolder(w.clone);
      expect(ownerState(w.clone)).toEqual(before);
    }
  }, 60_000);

  it("p7: a refused PR fails with GitHub's words and the pushed branch's name, and leaves the owner's folder alone", async () => {
    state.refusal = "GitHub said 422: acme does not take pull requests today";
    for (const { start, args } of BOTH) {
      const w = world(start);
      const before = ownerState(w.clone);
      const ended = await cirak(w.clone, ...args);
      expect(ended.ok).toBe(false);
      expect(ended.message).toContain("acme does not take pull requests today");
      const branches = newBranches(w.origin);
      expect(branches).toHaveLength(1);
      expect(ended.message).toContain(branches[0]!);
      expectNoSeparateFolder(w.clone);
      expect(ownerState(w.clone)).toEqual(before);
    }
  }, 60_000);

  it("p8: a different file at a parked workflow's destination on GitHub stops the switch by name, before any push", async () => {
    const w = world("hosted", { ".cirak/workflows/check.yaml": "the owner's own file\n" });
    expect(existsSync(join(w.clone, ".cirak", "workflows", "check.yaml"))).toBe(false);
    const before = ownerState(w.clone);
    const github = refsOf(w.origin);

    const ended = await cirak(w.clone, "ci", "local", "--github", "none");
    expect(ended.ok).toBe(false);
    expect(ended.message).toContain(".cirak/workflows/check.yaml");
    expect(refsOf(w.origin)).toEqual(github);
    expect(state.prs).toEqual([]);
    expectNoSeparateFolder(w.clone);
    expect(ownerState(w.clone)).toEqual(before);
  }, 60_000);

  it("p9: with --here and no GitHub login, the current folder changes, with no commit, push or PR", async () => {
    state.login = false;
    for (const { start, args } of BOTH) {
      const w = world(start);
      const before = ownerState(w.clone);
      const github = refsOf(w.origin);

      const ended = await cirak(w.clone, ...args, "--here");
      expect(ended).toMatchObject({ ok: true });
      const [from, to] = start === "hosted" ? [".github/workflows", ".cirak/workflows"] : [".cirak/workflows", ".github/workflows"];
      expect(load(w.clone).github).toBe(start === "hosted" ? "none" : null);
      for (const [name, text] of Object.entries(MANAGED)) {
        expect(existsSync(join(w.clone, from, name))).toBe(false);
        expect(readFileSync(join(w.clone, to, name), "utf8")).toBe(text);
      }
      const after = ownerState(w.clone);
      expect(after.branch).toBe(before.branch);
      expect(after.branches).toEqual(before.branches);
      expect(refsOf(w.origin)).toEqual(github);
      expect(state.prs).toEqual([]);
    }
  }, 60_000);

  it("p10: with no GitHub remote each command fails naming --here and changes no file", async () => {
    // The stop comes before the GitHub login is needed.
    state.login = false;
    for (const { start, args } of BOTH) {
      for (const remote of ["none", "elsewhere"] as const) {
        const w = world(start);
        if (remote === "none") sh(w.clone, "remote", "remove", "origin");
        else sh(w.clone, "remote", "set-url", "origin", join(w.dir, "elsewhere", "web.git"));
        const before = ownerState(w.clone);
        const ended = await cirak(w.clone, ...args);
        expect(ended.ok).toBe(false);
        expect(ended.message).toContain("--here");
        expect(ownerState(w.clone)).toEqual(before);
      }
    }
  }, 60_000);

  it("p11: with no commits in the folder's repo or on GitHub each command fails naming --here and changes no file", async () => {
    for (const { start, args } of BOTH) {
      const w = world(start);

      // The folder's own repo has no commit, though GitHub has some. This stop needs no login.
      const fresh = join(w.dir, "fresh");
      execFileSync("git", ["init", "-q", "-b", "trunk", fresh]);
      put(fresh, treeOf(start, MANAGED));
      sh(fresh, "remote", "add", "origin", w.origin);
      const freshBefore = ownerState(fresh);
      state.login = false;
      const inFresh = await cirak(fresh, ...args);
      state.login = true;
      expect(inFresh.ok).toBe(false);
      expect(inFresh.message).toContain("--here");
      expect(ownerState(fresh)).toEqual(freshBefore);

      // The folder has commits, but the GitHub repo is still empty.
      const empty = join(w.dir, "empty", "github.com", "acme", "web.git");
      mkdirSync(dirname(empty), { recursive: true });
      execFileSync("git", ["init", "-q", "--bare", "-b", "trunk", empty]);
      sh(w.clone, "remote", "set-url", "origin", empty);
      const cloneBefore = ownerState(w.clone);
      const onEmpty = await cirak(w.clone, ...args);
      expect(onEmpty.ok).toBe(false);
      expect(onEmpty.message).toContain("--here");
      expect(ownerState(w.clone)).toEqual(cloneBefore);
      expect(refsOf(empty)).toEqual([]);
    }
    expect(state.prs).toEqual([]);
  }, 60_000);
});
