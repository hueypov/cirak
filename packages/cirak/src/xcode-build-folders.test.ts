import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { checkPr, type CheckResult } from "./check.ts";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import { type Template, templateOf } from "./git-template.ts";
import type { Event } from "./lane.ts";
import { Lean } from "./lean.ts";
import { saveLane, workspace } from "./local.ts";
import { Store, testLayer } from "./store.ts";
import { stopLeftIn } from "./strays.ts";
import { next, say, type Target } from "./work.ts";

// Xcode's build folders go away with the copy or step folder they were built from (issue #120). Real git projects,
// copies, step folders and processes. GitHub and the model are stand-ins, and a small script writes build folders as
// Xcode would. A wrong match deletes real build folders, so every test has its own HOME. The project, and the project
// with step folders, are built once and copied for each test.

// The real one, but for the lane endings that ask for a stand-in (`end`): it lists every process on the machine.
vi.mock("./strays.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./strays.ts")>();
  return { ...real, stopLeftIn: vi.fn(real.stopLeftIn) };
});

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 8;
const PR = 7;
const STEPS = ["Triage", "Plan", "Build", "Fix", "Fix"] as const;
const ENDINGS = ["close", "triage", "merge"] as const;
type Ending = (typeof ENDINGS)[number];

const BASE = tmpdir();
const saved = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, CIRAK_HOME: process.env.CIRAK_HOME };
const made: Array<string> = [];

const lines = (file: string): ReadonlyArray<string> => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

/** Makes every folder under `dir` deletable again. */
const unlock = (dir: string): void => {
  chmodSync(dir, 0o755);
  for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) unlock(join(dir, entry.name));
};

const derivedIn = (home: string) => join(home, "Library", "Developer", "Xcode", "DerivedData");

/** The environment this file started with. */
const resetEnv = (): void => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};

afterEach(() => {
  resetEnv();
  for (const dir of made.splice(0)) {
    for (const pid of lines(join(dir, "writers"))) {
      try {
        process.kill(Number(pid), "SIGKILL");
      } catch {
        // It ended already.
      }
    }
    const derived = derivedIn(join(dir, "home"));
    if (existsSync(derived)) unlock(derived);
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- a machine

type Machine = {
  readonly dir: string;
  readonly home: string;
  /** Where check copies are made. */
  readonly tmp: string;
  /** çırak's own home. */
  readonly cirak: string;
  readonly derived: string;
};

type Shape = { readonly linked?: boolean; readonly tmpName?: string };

/**
 * A home, temp folder and çırak home in `dir`, and the environment set to them. `linked`: the last two are links. A
 * folder that a template brought is kept.
 */
const machineIn = (dir: string, over: Shape = {}): Machine => {
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const place = (name: string): string => {
    const at = join(dir, name);
    if (over.linked) {
      mkdirSync(join(dir, `${name}-real`));
      symlinkSync(join(dir, `${name}-real`), at);
    } else mkdirSync(at, { recursive: true });
    return at;
  };
  const tmp = place(over.tmpName ?? "tmp");
  const cirak = place("cirak");
  process.env.HOME = home;
  process.env.TMPDIR = tmp;
  process.env.CIRAK_HOME = cirak;
  // Never go on with the real home.
  expect(homedir()).toBe(home);
  expect(tmpdir()).toBe(tmp);
  return { dir, home, tmp, cirak, derived: derivedIn(home) };
};

/** A machine in a fresh folder, which starts as a copy of `template` when there is one. */
const machine = (over: Shape = {}, template?: Template): Machine => {
  const dir = mkdtempSync(join(BASE, "cirak-xcode-"));
  made.push(dir);
  // The first copy builds the template: in the shared temp folder, not in the one of the test's last machine.
  resetEnv();
  template?.copyTo(dir);
  return machineIn(dir, over);
};

/** The texts of a folder's files, by path in it. */
type Files = Readonly<Record<string, string>>;

const escaped = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const plistOf = (key: string, value: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>LastAccessedDate</key>
\t<date>2026-12-23T10:00:00Z</date>
\t<key>${key}</key>
\t<string>${escaped(value)}</string>
</dict>
</plist>
`;

/** What Xcode leaves for a project at `workspacePath`. */
const buildOf = (workspacePath: string): Files => ({ "info.plist": plistOf("WorkspacePath", workspacePath), "Build/App.o": "built" });

const put = (m: Machine, name: string, files: Files): void => {
  for (const [path, text] of Object.entries(files)) {
    const file = join(m.derived, name, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
};

/** What is in DerivedData now. */
const builds = (m: Machine): ReadonlyArray<string> => readdirSync(m.derived).toSorted();

/** Every file under `dir`, with its text. */
const snapshot = (dir: string, under = ""): Record<string, string> => {
  const found: Record<string, string> = {};
  for (const entry of readdirSync(join(dir, under), { withFileTypes: true })) {
    const path = join(under, entry.name);
    if (entry.isDirectory()) Object.assign(found, snapshot(dir, path));
    else found[path] = readFileSync(join(dir, path), "utf8");
  }
  return found;
};

/** Each of these folders is still there with all its files. A text with a place in `{}` is only looked for. */
const expectKept = (m: Machine, folders: Readonly<Record<string, Files>>, label: string): void => {
  for (const [name, files] of Object.entries(folders))
    for (const [path, text] of Object.entries(files)) {
      const file = join(m.derived, name, path);
      expect(existsSync(file), `${label}: ${name}/${path}`).toBe(true);
      if (!/\{[a-z]+\}/.test(text)) expect(readFileSync(file, "utf8"), `${label}: ${name}/${path}`).toBe(text);
    }
};

/** Folders that say nothing usable about where they came from, though most of them name `copy`. */
const unreadable = (copy: string, fromHere: string): Readonly<Record<string, Files>> => ({
  "ModuleCache.noindex": { "Session.modulevalidation": "cache", "A1/Swift.pcm": "module" },
  "Missing-a": { "Build/App.o": "built" },
  "Binary-b": { "info.plist": `bplist00\u0000WorkspacePath\u0000${copy}/App.xcodeproj\u0000`, "Build/App.o": "built" },
  "Text-c": { "info.plist": `WorkspacePath = ${copy}/App.xcodeproj\n`, "Build/App.o": "built" },
  "Cut-d": { "info.plist": `<plist version="1.0"><dict><key>WorkspacePath</key><string>${copy}/App`, "Build/App.o": "built" },
  "NoPath-e": { "info.plist": plistOf("SomethingElse", `${copy}/App.xcodeproj`), "Build/App.o": "built" },
  "Empty-f": buildOf(""),
  "Relative-g": buildOf(`${fromHere}/App.xcodeproj`),
});

/** This user cannot delete from a locked folder or read a sealed one: without that the failure tests prove nothing. */
const expectLocksHold = (m: Machine): void => {
  const probe = join(m.dir, "probe");
  mkdirSync(probe);
  writeFileSync(join(probe, "file"), "x");
  chmodSync(probe, 0o555);
  expect(() => rmSync(join(probe, "file"))).toThrow();
  chmodSync(probe, 0o000);
  expect(() => readdirSync(probe)).toThrow();
  chmodSync(probe, 0o755);
};

// ---------------------------------------------------------------- git

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const commit = (at: string, text: string): string => {
  mkdirSync(join(at, "src"), { recursive: true });
  writeFileSync(join(at, "src", "posts.ts"), text);
  sh(at, "add", "-A");
  sh(at, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "posts");
  return sh(at, "rev-parse", "HEAD");
};

/** A project folder on main, with an origin that has main. */
const project = (m: Machine): string => {
  const origin = join(m.dir, "origin.git");
  const root = join(m.dir, "project");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  commit(root, "export const post = () => 0;\n");
  sh(root, "remote", "add", "origin", origin);
  sh(root, "push", "-q", "origin", "main");
  return root;
};

// ---------------------------------------------------------------- checks

type Job = {
  /** The folders to write in DerivedData. `{hash}` in a name is the copy's; see the script for the places in a text. */
  readonly builds: Readonly<Record<string, Files>>;
  /** Folders to make in the copy. */
  readonly dirs: ReadonlyArray<string>;
  /** Links to make in the copy: name and target. */
  readonly links: ReadonlyArray<readonly [string, string]>;
  /** Name the copy as TMPDIR spells it, not resolved. */
  readonly linked: boolean;
  /** Make each written build folder one that cannot be deleted. */
  readonly locked: boolean;
  /** Make DerivedData one that cannot be read. */
  readonly sealed: boolean;
  /** Leave a process behind that keeps writing the build folders. */
  readonly writer: boolean;
  /** Never end. */
  readonly hang: boolean;
  readonly exit: number;
};

// Reads its job from a file beside it, so that the check's command, which an answer may quote, is always the same.
const SCRIPT = `
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const beside = dirname(process.argv[1]);
const job = JSON.parse(readFileSync(join(beside, "job.json"), "utf8"));
const derived = join(process.env.HOME, "Library", "Developer", "Xcode", "DerivedData");
const real = process.cwd();
const tmp = process.env.TMPDIR;
const copy = job.linked ? join(tmp, relative(realpathSync(tmp), real)) : real;
const hash = createHash("sha1").update(copy).digest("hex").slice(0, 12);
const xml = (text) => text.split("&").join("&amp;");
const places = { "{copy}": copy, "{at}": dirname(copy), "{relative}": relative(job.from, real) };
const fill = (text) => Object.entries(places).reduce((now, [place, path]) => now.split(place).join(xml(path)), text);
const names = Object.keys(job.builds).map((name) => [name, name.split("{hash}").join(hash)]);

const write = () => {
  for (const [key, name] of names)
    for (const [path, text] of Object.entries(job.builds[key])) {
      const file = join(derived, name, path);
      if (existsSync(file)) continue;
      mkdirSync(dirname(file), { recursive: true });
      // Whole or not there, never half written.
      writeFileSync(file + ".new", fill(text));
      renameSync(file + ".new", file);
    }
};

if (process.argv[2] === "keep-writing") {
  appendFileSync(join(beside, "writers"), process.pid + "\\n");
  const until = Date.now() + 60000;
  let n = 0;
  setInterval(() => {
    if (Date.now() > until) process.exit(0);
    try {
      write();
      for (const [, name] of names) writeFileSync(join(derived, name, "Build", "part-" + (n++ % 20) + ".o"), "part");
    } catch {}
  }, 10);
} else {
  if (existsSync(derived)) chmodSync(derived, 0o755);
  for (const dir of job.dirs) mkdirSync(join(real, dir), { recursive: true });
  for (const [name, target] of job.links) symlinkSync(target, join(real, name));
  write();
  for (const [, name] of names) appendFileSync(join(beside, "made"), name + "\\n");
  if (job.locked) for (const [, name] of names) chmodSync(join(derived, name, "Build"), 0o555);
  if (job.sealed) chmodSync(derived, 0);
  if (job.writer) spawn(process.execPath, [process.argv[1], "keep-writing"], { cwd: real, detached: true, stdio: "ignore" }).unref();
  if (job.hang) {
    setInterval(() => {}, 1000);
    writeFileSync(join(beside, "hanging"), "");
  } else process.exitCode = job.exit;
}
`;

/** An Xcode build of the copy the check runs in. */
const OWN_BUILD: Readonly<Record<string, Files>> = { "App-{hash}": buildOf("{copy}/App.xcodeproj") };

/** A project whose HEAD is PR #1's head. */
const prTemplate = templateOf((dir) => {
  const root = project(machineIn(dir));
  commit(root, "export const post = () => 1;\n");
  sh(root, "push", "-q", "origin", "HEAD:refs/pull/1/head");
  // Each machine makes its own, which may be a link.
  for (const name of ["tmp", "cirak"]) rmSync(join(dir, name), { recursive: true });
});
afterAll(() => prTemplate.drop());

/**
 * Runs `work`, whose command has a time limit of `seconds`, and lets the limit pass as soon as `ready` says so. Only
 * the timeouts are fake: `stopLeftIn` reads the real `Date` while it waits for a process to end.
 */
const stoppedOnce = async <A>(ready: () => boolean, seconds: number, work: () => Promise<A>): Promise<A> => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const poll = setInterval(() => {
    if (!ready()) return;
    clearInterval(poll);
    vi.advanceTimersByTime(seconds * 1000);
  }, 10);
  try {
    return await work();
  } finally {
    clearInterval(poll);
    vi.useRealTimers();
  }
};

/** A machine with a project that has PR #1, and ways to run its one check, which does `job`. */
const checks = (over: Shape = {}) => {
  const m = machine(over, prTemplate);
  const root = join(m.dir, "project");
  const head = sh(root, "rev-parse", "HEAD");
  const script = join(m.dir, "fake-xcodebuild.mjs");
  writeFileSync(script, SCRIPT);
  const check = (over: Partial<Job>, within = 60): Promise<CheckResult> => {
    const job: Job = {
      builds: OWN_BUILD,
      dirs: ["App.xcodeproj"],
      links: [],
      linked: false,
      locked: false,
      sealed: false,
      writer: false,
      hang: false,
      exit: 0,
      ...over,
    };
    writeFileSync(join(m.dir, "job.json"), JSON.stringify({ ...job, from: realpathSync(process.cwd()) }));
    const config: Config = { ...defaults, install: [], within, checks: [{ name: "app", run: [process.execPath, script] }] };
    return checkPr(root, 1, head, config);
  };
  /** A check that never ends, stopped at its limit once its script, and the writer it leaves, have done their work. */
  const stopped = (over: Partial<Job>, within: number): Promise<CheckResult> => {
    const hanging = join(m.dir, "hanging");
    rmSync(hanging, { force: true });
    const ready = () => existsSync(hanging) && (!over.writer || madeBy(m).some((name) => wroteParts(m, name)));
    return stoppedOnce(ready, within, () => check({ ...over, hang: true }, within));
  };
  return { m, root, check, stopped };
};

/** Whether the process a check left behind has written in this build folder. */
const wroteParts = (m: Machine, name: string): boolean => {
  const at = join(m.derived, name, "Build");
  return existsSync(at) && readdirSync(at).some((file) => file.startsWith("part-"));
};

/** The build folders the check's script made so far. */
const madeBy = (m: Machine) => lines(join(m.dir, "made"));

/** The check copies on disk now. */
const copies = (m: Machine) => readdirSync(m.tmp).filter((name) => name.startsWith("cirak-check-"));

// ---------------------------------------------------------------- lanes

const laneConfig: Config = { ...defaults, github: "none", checks: [{ name: "ok", run: ["true"] }] };

type LaneWorld = { readonly m: Machine; readonly root: string; readonly target: Target; readonly folders: ReadonlyArray<string>; readonly sha: string };

/** A project whose issue has five step folders, and one commit saved on its lane. */
const laneOn = (m: Machine): LaneWorld => {
  const root = project(m);
  const folders = STEPS.map((step) => workspace(root, repo, ISSUE, step, { _tag: "Default" }));
  const sha = commit(folders[2]!, "export const post = () => 1;\n");
  saveLane(root, { issue: ISSUE, branch: `cirak-${ISSUE}`, published: false }, sha);
  return worldOf(m, folders, sha);
};

const worldOf = (m: Machine, folders: ReadonlyArray<string>, sha: string): LaneWorld => {
  const root = join(m.dir, "project");
  return { m, root, target: { repo, issue: ISSUE, root, config: laneConfig }, folders, sha };
};

/** What `laneOn` answered for the template, in a file each copy has: the step folders' paths in it, and the commit. */
const LANE = "lane.json";
const laneTemplate = templateOf((dir) => {
  const { folders, sha } = laneOn(machineIn(dir));
  writeFileSync(join(dir, LANE), JSON.stringify({ folders: folders.map((at) => relative(dir, at)), sha }));
});
afterAll(() => laneTemplate.drop());

/** A fresh machine with what `laneOn` makes. */
const readyLane = (): LaneWorld => {
  const m = machine({}, laneTemplate);
  const lane = JSON.parse(readFileSync(join(m.dir, LANE), "utf8")) as { readonly folders: ReadonlyArray<string>; readonly sha: string };
  return worldOf(m, lane.folders.map((at) => join(m.dir, at)), lane.sha);
};

/** The issue's step folders on disk now. */
const left = (w: LaneWorld): ReadonlyArray<string> => readdirSync(join(w.m.cirak, "work")).filter((name) => /^o-r-8-[a-z]+-\d+$/.test(name));

const toBuild: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["posts once"] },
  { _tag: "Planned", plan: "Post once" },
  { _tag: "PlanApproved" },
];

/** Triage's answer: there is nothing to build. */
const NOTHING_TO_DO = { answer: "no", doneWhen: [], rule: "not_work", reason: "It asks for nothing.", duplicateOf: null, question: null, options: [] };

/** Runs `use` on a store that holds `events`, and answers the lane's state after. */
const run = (w: LaneWorld, events: ReadonlyArray<Event>, use: Effect.Effect<unknown, unknown, Store | Forge | Lean>): Promise<string> => {
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
  const rules = rulesOf(laneConfig);
  const no = () => Effect.die("not used in this test");
  const forge = Forge.of({
    canonical: no,
    defaultBranch: no,
    openPr: no,
    prFor: no,
    login: no,
    reviews: no,
    checkRuns: no,
    issue: () => Effect.succeed({ number: ISSUE, title: "Post once", body: "posts once", open: true, labels: [], url: `https://github.com/o/r/issues/${ISSUE}` }),
    issues: () => Effect.succeed([]),
    comment: () => Effect.succeed({ url: `https://github.com/o/r/issues/${ISSUE}#issuecomment-1` }),
    setLabel: () => Effect.void,
    closeIssue: () => Effect.void,
    pr: () => Effect.succeed({ head: w.sha, branch: `cirak-${ISSUE}`, state: "open", merged: null, url: `https://github.com/o/r/pull/${PR}` }),
    merge: () => Effect.succeed("c".repeat(40)),
  } as unknown as Forge["Service"]);
  const lean = Lean.of({
    run: () => Effect.succeed({ session: "triage-session", form: NOTHING_TO_DO, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 }),
  } as unknown as Lean["Service"]);
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      let kept = yield* store.read(repo, ISSUE, rules);
      for (const event of events) kept = yield* store.append(repo, ISSUE, kept, event, rules);
      yield* use.pipe(Effect.provideService(Forge, forge), Effect.provideService(Lean, lean));
      return (yield* store.read(repo, ISSUE, rules)).lane._tag as string;
    }).pipe(Effect.provide(layer)) as Effect.Effect<string, unknown>,
  );
};

/**
 * Ends the lane one way, and checks that it ended. No process runs in these lanes' folders, so none is looked for,
 * which is slow. p4 ends one lane each way with the real search.
 */
const end = async (w: LaneWorld, ending: Ending): Promise<void> => {
  const real = vi.mocked(stopLeftIn).getMockImplementation()!;
  vi.mocked(stopLeftIn).mockImplementation(() => 0);
  try {
    await endForReal(w, ending);
  } finally {
    vi.mocked(stopLeftIn).mockImplementation(real);
  }
};

const endForReal = async (w: LaneWorld, ending: Ending): Promise<void> => {
  if (ending === "close") expect(await run(w, toBuild, say(w.target, { close: "split", keepIssue: false })), ending).toBe("Closed");
  else if (ending === "triage") expect(await run(w, [], next(w.target)), ending).toBe("Closed");
  else {
    sh(w.root, "push", "-q", "origin", `${w.sha}:refs/pull/${PR}/head`, `${w.sha}:refs/heads/cirak-${ISSUE}`);
    const toShip: ReadonlyArray<Event> = [
      ...toBuild,
      { _tag: "Built", pr: PR },
      { _tag: "ChecksPassed", sha: w.sha },
      { _tag: "ReviewPassed", sha: w.sha, judged: [{ id: "c1", version: 1 }] },
    ];
    expect(await run(w, toShip, next(w.target)), ending).toBe("Done");
  }
};

/** One build folder for each step folder, with its project on disk. Answers their names. */
const buildEach = (w: LaneWorld): ReadonlyArray<string> =>
  w.folders.map((at, i) => {
    mkdirSync(join(at, "App.xcodeproj"));
    put(w.m, `App-${i}`, buildOf(join(at, "App.xcodeproj")));
    return `App-${i}`;
  });

describe("Xcode's build folders", { timeout: 180_000 }, () => {
  it("p1: a check that passes, or fails on the PR and the default branch, leaves none of its build folders", async () => {
    const { m: passing, check: pass } = checks();
    expect(await pass({})).toEqual({ _tag: "Green", ran: ["app"] });
    expect(madeBy(passing)).toHaveLength(1);
    expect(builds(passing)).toEqual([]);

    const { m: failing, check: fail } = checks();
    expect(await fail({ exit: 1 })).toMatchObject({ _tag: "MainRed", name: "app" });
    // Two for the PR's copies, two for the default branch's: a check that fails runs once more in a fresh copy.
    expect(new Set(madeBy(failing)).size).toBe(4);
    expect(builds(failing)).toEqual([]);
  });

  it("p2: a check stopped at its time limit leaves no build folder and still says it was stopped", async () => {
    // The one real wait for a limit here: p3 and p9 let theirs pass early.
    const { m, check } = checks();
    const answer = await check({ hang: true }, 3);
    expect(madeBy(m)).toHaveLength(1);
    expect(answer).toMatchObject({ _tag: "Broken", why: expect.stringMatching(/stopped after 3\s?s/) });
    expect(builds(m)).toEqual([]);
  });

  it("p3: a process that a stopped check left writing does not bring the build folder back", async () => {
    const { m, stopped } = checks();
    const answer = await stopped({ writer: true }, 5);
    expect(answer._tag).toBe("Broken");
    expect(madeBy(m)).toHaveLength(1);
    // The fixture holds: the second process ran.
    const writers = lines(join(m.dir, "writers"));
    expect(writers).toHaveLength(1);

    expect(builds(m)).toEqual([]);
    // It writes every few milliseconds while it runs, so the folder stays away only if it has ended.
    expect(() => process.kill(Number(writers[0]), 0)).toThrow();
    expect(builds(m)).toEqual([]);
  });

  it("p4: every ending of a lane removes the build folders of all its step folders", async () => {
    for (const ending of ENDINGS) {
      const w = readyLane();
      expect(buildEach(w)).toHaveLength(5);
      // This one's project, and the folder that held it, are gone from the step folder.
      put(w.m, "Gone-5", buildOf(join(w.folders[1]!, "ios", "App.xcodeproj")));
      expect(existsSync(join(w.folders[1]!, "ios"))).toBe(false);
      expect(builds(w.m)).toHaveLength(6);

      await endForReal(w, ending);

      expect(builds(w.m), ending).toEqual([]);
    }
  });

  it("p5: a build folder goes whether its path is spelled through a link or resolved", async () => {
    for (const linked of [true, false]) {
      const { m, check } = checks({ linked: true });
      expect((await check({ linked }))._tag).toBe("Green");
      expect(madeBy(m)).toHaveLength(1);
      expect(builds(m), `check, linked: ${linked}`).toEqual([]);
    }

    const w = laneOn(machine({ linked: true }));
    w.folders.forEach((at, i) => {
      expect(realpathSync(at)).not.toBe(at);
      mkdirSync(join(at, "App.xcodeproj"));
      put(w.m, `Linked-${i}`, buildOf(join(at, "App.xcodeproj")));
      put(w.m, `Resolved-${i}`, buildOf(join(realpathSync(at), "App.xcodeproj")));
      // The same, for a project that is no longer there.
      put(w.m, `LinkedGone-${i}`, buildOf(join(at, "ios", "App.xcodeproj")));
      put(w.m, `ResolvedGone-${i}`, buildOf(join(realpathSync(at), "ios", "App.xcodeproj")));
    });
    await end(w, "close");
    expect(builds(w.m), "lane").toEqual([]);
  });

  it("p6: build folders of the owner, other lanes, look-alike names and paths that lead out are kept", async () => {
    const { m, check } = checks();
    // Beside the check copies, so that `..` leads to it from a copy.
    const own = join(m.tmp, "own");
    mkdirSync(join(own, "App.xcodeproj"), { recursive: true });
    const kept: Readonly<Record<string, Files>> = {
      "Own-1": buildOf(join(own, "App.xcodeproj")),
      "Lane-2": buildOf(join(m.cirak, "work", "o-r-86-build-1", "App.xcodeproj")),
      "Longer-3": buildOf("{copy}-2/App.xcodeproj"),
      "Longer-4": buildOf("{at}0/copy/App.xcodeproj"),
      "Dots-5": buildOf("{copy}/../../own/App.xcodeproj"),
      "Link-6": buildOf("{copy}/elsewhere/App.xcodeproj"),
    };
    // The copy's own build folder is there too, so the clean-up has something to do.
    expect((await check({ builds: { ...OWN_BUILD, ...kept }, links: [["elsewhere", own]] }))._tag).toBe("Green");
    expect(madeBy(m)).toHaveLength(7);
    expectKept(m, kept, "check");

    for (const ending of ENDINGS) {
      const w = readyLane();
      buildEach(w);
      const mine = join(w.m.dir, "own");
      const other = workspace(w.root, repo, 86, "Build", { _tag: "Default" });
      const longer = `${w.folders[2]!}-old`;
      for (const at of [mine, other, longer]) mkdirSync(join(at, "App.xcodeproj"), { recursive: true });
      symlinkSync(mine, join(w.folders[2]!, "elsewhere"));
      const others: Readonly<Record<string, Files>> = {
        "Own-1": buildOf(join(mine, "App.xcodeproj")),
        "Lane-2": buildOf(join(other, "App.xcodeproj")),
        "Longer-3": buildOf(join(longer, "App.xcodeproj")),
        // No folder of this name: only the text starts like the removed one.
        "Longer-4": buildOf(`${w.folders[2]!}0/App.xcodeproj`),
        "Dots-5": buildOf(`${w.folders[2]!}/../${basename(other)}/App.xcodeproj`),
        "Link-6": buildOf(`${w.folders[2]!}/elsewhere/App.xcodeproj`),
      };
      for (const [name, files] of Object.entries(others)) put(w.m, name, files);

      await end(w, ending);

      expectKept(w.m, others, ending);
    }
  });

  it("p7: the shared module cache and folders with no usable WorkspacePath are kept", async () => {
    const { m, check } = checks();
    const kept = unreadable("{copy}", "{relative}");
    expect((await check({ builds: { ...OWN_BUILD, ...kept } }))._tag).toBe("Green");
    expect(madeBy(m)).toHaveLength(1 + Object.keys(kept).length);
    expectKept(m, kept, "check");

    for (const ending of ENDINGS) {
      const w = readyLane();
      buildEach(w);
      const at = w.folders[2]!;
      const others = unreadable(at, relative(realpathSync(process.cwd()), realpathSync(at)));
      for (const [name, files] of Object.entries(others)) put(w.m, name, files);

      await end(w, ending);

      expectKept(w.m, others, ending);
    }
  });

  it("p8: a project with & in its name, in a folder with a non-ASCII name, leaves no build folder", async () => {
    // The second time the copies' own folder has the & too, so the path is right only once it is decoded.
    for (const tmpName of ["tmp", "R&D"]) {
      const { m, check } = checks({ tmpName });
      const project = "Überblick-ışık/Salt & Pepper.xcodeproj";
      const build = buildOf(`{copy}/${project}`);
      expect(build["info.plist"]).toContain("Salt &amp; Pepper");
      expect((await check({ dirs: [project], builds: { "Salt_&_Pepper-{hash}": build } }))._tag).toBe("Green");
      expect(madeBy(m)).toHaveLength(1);
      expect(builds(m), tmpName).toEqual([]);
    }
  });

  it("p9: a build folder that cannot be deleted, or an unreadable DerivedData, changes no check's answer", async () => {
    const outcomes = [
      { tag: "Green", exit: 0 },
      { tag: "MainRed", exit: 1 },
      { tag: "Broken", exit: null },
    ] as const;
    for (const { tag, exit } of outcomes) {
      const { m, root, check, stopped } = checks();
      expectLocksHold(m);
      const answerOf = (job: Partial<Job>) => (exit === null ? stopped(job, 3) : check({ ...job, exit }));
      const plain = await answerOf({ builds: {} });
      expect(plain._tag).toBe(tag);
      expect(madeBy(m)).toEqual([]);

      for (const fault of [{ locked: true }, { sealed: true }]) {
        const label = `${tag}, ${JSON.stringify(fault)}`;
        const before = madeBy(m).length;
        const answer = await answerOf(fault);
        expect(madeBy(m).length, label).toBeGreaterThan(before);
        expect(answer, label).toEqual(plain);
        expect(copies(m), label).toEqual([]);
        expect(sh(root, "worktree", "list", "--porcelain").match(/^worktree /gm), label).toHaveLength(1);
      }
    }
  });

  it("p10: a build folder that cannot be deleted, or an unreadable DerivedData, does not stop a lane's end", async () => {
    for (const ending of ENDINGS)
      for (const fault of ["locked", "sealed"] as const) {
        const w = readyLane();
        expectLocksHold(w.m);
        const names = buildEach(w);
        if (fault === "locked") chmodSync(join(w.m.derived, names[0]!, "Build"), 0o555);
        else chmodSync(w.m.derived, 0o000);
        expect(left(w)).toHaveLength(5);

        await end(w, ending);

        expect(left(w), `${ending}, ${fault}`).toEqual([]);
      }
  });

  it("p11: a build folder that cannot be deleted does not keep the lane's other build folders", async () => {
    // Nobody promised an order, so each folder is the stuck one once: one of them is the first.
    for (const stuck of STEPS.keys()) {
      const w = readyLane();
      expectLocksHold(w.m);
      const names = buildEach(w);
      chmodSync(join(w.m.derived, names[stuck]!, "Build"), 0o555);

      await end(w, "close");

      expect(builds(w.m).filter((name) => name !== names[stuck]), `stuck: ${names[stuck]}`).toEqual([]);
    }
  });

  it("p12: with no DerivedData, or none from this repo, answers stay the same and the home folder loses nothing", async () => {
    for (const has of ["no DerivedData", "only other projects"] as const) {
      const fill = (m: Machine): Readonly<Record<string, string>> => {
        mkdirSync(join(m.home, "Library", "Preferences"), { recursive: true });
        writeFileSync(join(m.home, "Library", "Preferences", "app.plist"), "settings");
        writeFileSync(join(m.home, "notes.txt"), "mine");
        if (has === "only other projects") {
          put(m, "Own-1", buildOf(join(m.home, "code", "App.xcodeproj")));
          put(m, "ModuleCache.noindex", { "Session.modulevalidation": "cache" });
        }
        return snapshot(m.home);
      };
      const same = (m: Machine, before: Readonly<Record<string, string>>, label: string) => {
        expect(snapshot(m.home), label).toMatchObject(before);
        expect(existsSync(m.derived), label).toBe(has === "only other projects");
      };

      const { m, check } = checks();
      const before = fill(m);
      expect(await check({ builds: {} }), has).toEqual({ _tag: "Green", ran: ["app"] });
      expect(await check({ builds: {}, exit: 1 }), has).toMatchObject({ _tag: "MainRed", name: "app" });
      expect(copies(m), has).toEqual([]);
      same(m, before, `check, ${has}`);

      for (const ending of ENDINGS) {
        const w = readyLane();
        const then = fill(w.m);
        await end(w, ending);
        expect(left(w), `${ending}, ${has}`).toEqual([]);
        same(w.m, then, `${ending}, ${has}`);
      }
    }
  });
});
