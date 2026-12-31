import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Effect } from "effect";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { defaults, rulesOf } from "./config.ts";
import { templateOf } from "./git-template.ts";
import { handedOn, newerCopy } from "./guard.ts";
import type { Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { laneRef, stepFolders, workspace } from "./local.ts";
import { layer as storeLayer, Store } from "./store.ts";

// Each `cirak` call here is a real process: `workspace` never yields, so calls inside one process cannot race.

const BIN = fileURLToPath(new URL("./bin.ts", import.meta.url));
const REPO = { owner: "acme", name: "web" };
const RULES = rulesOf(defaults);
const LIMIT = 120_000;
/** When a `cirak` call is stopped: well before the 120 seconds a call waits for the copies' lock. */
const DEADLINE = 40_000;
/** Fresh homes for the tests about calls at once: a race may not show every time. */
const ROUNDS = 3;

/** GitHub's API as a preload script: acme's repos, and a place for comments and labels. */
const GITHUB = `
const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : (input.url ?? String(input)));
  const method = init?.method ?? input.method ?? "GET";
  const repo = /^\\/repos\\/(acme\\/(?:web|api))$/.exec(url.pathname);
  if (repo !== null) return json({ full_name: repo[1], default_branch: "main" });
  if (url.pathname.endsWith("/comments") && method === "POST")
    return json({ id: 1, html_url: "https://github.com/acme/web/issues/58#issuecomment-1" }, 201);
  if (url.pathname.endsWith("/labels")) return json(method === "POST" ? [{ name: "cirak" }] : []);
  return json({ message: "Not Found" }, 404);
};
`;

/** This process's environment without what an agent session, a git hook or a test runner may have put there. */
const cleanEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env))
    if (!key.startsWith("GIT_") && !["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "NODE_OPTIONS"].includes(key)) env[key] = value;
  return {
    ...env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  };
};

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] }).trim();

const commitAll = (at: string, message: string) => {
  git(at, "add", "-A");
  git(at, "commit", "-q", "-m", message);
  return git(at, "rev-parse", "HEAD");
};

const made: Array<string> = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

type World = { readonly dir: string; readonly home: string; readonly clone: string; readonly main: string; readonly report: string };

/** Moves a lane of `repo` by `events` on the real ledger of the world made last. Answers the lane. */
const advanceIn = (repo: Repo, issue: number, ...events: ReadonlyArray<Event>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      let kept = yield* store.read(repo, issue, RULES);
      for (const event of events) kept = yield* store.append(repo, issue, kept, event, RULES);
      return kept.lane;
    }).pipe(Effect.provide(storeLayer)),
  );

const advance = (issue: number, ...events: ReadonlyArray<Event>) => advanceIn(REPO, issue, ...events);

const laneOf = (issue: number) => advance(issue);

const ONE_TASK: Event = { _tag: "Planned", plan: "Add the page." };
const TWO_TASKS: Event = {
  _tag: "Planned",
  plan: "Add the page, then link it.",
  tasks: [
    { title: "Add the page", criteria: ["c1"], files: ["page.txt"] },
    { title: "Link the page", criteria: ["c2"], files: ["link.txt"] },
  ],
};

const originIn = (dir: string) => join(dir, "github.com", "acme", "web.git");

/** The file in each copy of the project that holds the default branch's commit. */
const MAIN_COMMIT = "main-commit";

// Where this file's time goes (issue #163): run alone, before and after in turns, three times each, on a busy machine
// (load 25 to 73). The fastest run of each, for 24 worlds and 92 `cirak` processes:
//   building the git project for each world: 80.6 s. Processes 86%, git setup 11% (8.6 s), ledger, cleanup and rest 3%.
//   copying one ready project instead:       78.0 s. Processes 94%, git setup 2% (1.3 s), ledger, cleanup and rest 4%.
// So the git project is shared. Whole runs differed by more than that gain, up to 128 s, but the git setup was
// shorter in every run. The processes are what the tests check, so they stay.

/** A local origin for acme/web, the folder it was filled from, and one project clone. */
const project = templateOf((dir) => {
  mkdirSync(join(dir, "github.com", "acme"), { recursive: true });
  const origin = originIn(dir);
  const seed = join(dir, "seed");
  const clone = join(dir, "project");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "init", "-q", "-b", "main", seed);
  writeFileSync(join(seed, "README.md"), "web\n");
  writeFileSync(join(seed, "tracked.txt"), "main\n");
  writeFileSync(join(dir, MAIN_COMMIT), commitAll(seed, "main"));
  git(seed, "push", "-q", origin, "main");
  git(dir, "clone", "-q", origin, clone);
  // By the time a lane is at Build, çırak has fetched the default branch many times.
  git(clone, "fetch", "-q", "--no-tags", "origin", "+HEAD:refs/cirak/base");
});
afterAll(() => project.drop());

/** The test's own copy of the project, and one çırak home with issues 58 and 59 at Build. */
const world = async (plan: Event = ONE_TASK): Promise<World> => {
  // The real path: macOS names its temp folder through a link, and a child's working folder comes back without it.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cirak-one-copy-")));
  made.push(dir);
  const home = join(dir, "cirak-home");
  project.copyTo(dir);
  const clone = join(dir, "project");
  const main = readFileSync(join(dir, MAIN_COMMIT), "utf8");
  for (const folder of [home, join(dir, "xdg"), join(dir, "user")]) mkdirSync(folder);
  writeFileSync(join(dir, "github.mjs"), GITHUB);
  const report = join(dir, "report.json");
  writeFileSync(report, JSON.stringify({ summary: "Added the page.", deviations: [] }));
  vi.stubEnv("CIRAK_HOME", home);
  for (const issue of [58, 59]) {
    const lane = await advance(issue, { _tag: "Triaged", doneWhen: ["the page is there", "the page is linked"] }, plan, { _tag: "PlanApproved" });
    expect(lane._tag).toBe("Build");
  }
  return { dir, home, clone, main, report };
};

type Who = { readonly claude?: string; readonly codex?: string };
type Ran = { readonly code: number | null; readonly out: string; readonly err: string };

/** Runs `cirak` as a process of its own, called by `who`. It is stopped at the deadline, and then has no exit code. */
const cirak = (w: World, who: Who, cwd: string, ...args: ReadonlyArray<string>) =>
  new Promise<Ran>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...cleanEnv(),
      HOME: join(w.dir, "user"),
      CIRAK_HOME: w.home,
      XDG_CONFIG_HOME: join(w.dir, "xdg"),
      GITHUB_TOKEN: "not-a-real-token",
      NODE_OPTIONS: `--import=${pathToFileURL(join(w.dir, "github.mjs")).href}`,
      ...(who.claude !== undefined && { CLAUDE_CODE_SESSION_ID: who.claude }),
      ...(who.codex !== undefined && { CODEX_THREAD_ID: who.codex }),
    };
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: DEADLINE,
      killSignal: "SIGKILL",
    });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => (out += text));
    child.stderr.setEncoding("utf8").on("data", (text: string) => (err += text));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
  });

const ask = (w: World, who: Who, issue = 58, step = "Build") =>
  cirak(w, who, w.clone, "workspace", "--repo", "acme/web", "--issue", String(issue), "--step", step);

/** The folder a call printed, as `tail -1` reads it. The call must have succeeded. */
const printed = (ran: Ran): string => {
  expect(ran.code, ran.err).toBe(0);
  const folder = ran.out.trim().split("\n").at(-1) ?? "";
  expect(existsSync(folder), `printed "${folder}"`).toBe(true);
  return folder;
};

const folderFor = async (w: World, who: Who, issue = 58, step = "Build") => printed(await ask(w, who, issue, step));

const built = (w: World, who: Who, at: string, issue = 58) =>
  cirak(w, who, at, "built", "--repo", "acme/web", "--issue", String(issue), "--report-file", w.report);

/** Five calls started together. Answers them in the order they ended. */
const fiveAtOnce = async (w: World, who: Who): Promise<ReadonlyArray<Ran>> => {
  const ended: Array<Ran> = [];
  await Promise.all(Array.from({ length: 5 }, () => ask(w, who).then((ran) => ended.push(ran))));
  return ended;
};

/** Every copy of the project on disk, as git lists them, without the project's own folder. */
const copies = (w: World) =>
  git(w.clone, "worktree", "list", "--porcelain")
    .split("\n")
    .flatMap((line) => (line.startsWith("worktree ") ? [line.slice("worktree ".length)] : []))
    .filter((path) => path !== w.clone && existsSync(path));

/** Puts one more commit on the lane, as code does when it takes main in: the lane is now ahead of the builder's copy. */
const laneMovesOn = (w: World, issue: number): string => {
  const tip = git(w.clone, "rev-parse", laneRef(issue));
  const next = git(w.clone, "commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "Merge the default branch");
  git(w.clone, "update-ref", laneRef(issue), next);
  return next;
};

const FIRST: Who = { claude: "session-first" };
const SECOND: Who = { claude: "session-second" };

describe("one session asks for its copy several times at once", () => {
  it("p1: five calls at once all succeed and print the same folder", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const w = await world();
      const folders = (await fiveAtOnce(w, FIRST)).map(printed);
      expect(folders).toHaveLength(5);
      expect(new Set(folders).size).toBe(1);
    }
  }, LIMIT);

  it("p2: five calls at once leave exactly one copy on disk", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const w = await world();
      const ran = await fiveAtOnce(w, FIRST);
      for (const call of ran) expect(call.code, call.err).toBe(0);
      expect(copies(w)).toHaveLength(1);
    }
  }, LIMIT);

  it("p3: work committed in the first folder printed is accepted by cirak built, and the lane leaves Build", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const w = await world();
      const folders = (await fiveAtOnce(w, FIRST)).map(printed);
      const at = folders[0]!;
      writeFileSync(join(at, "page.txt"), "page\n");
      const work = commitAll(at, "Add the page");
      const done = await built(w, FIRST, at);
      expect(done.code, done.err).toBe(0);
      expect((await laneOf(58))._tag).not.toBe("Build");
      expect(git(w.clone, "rev-parse", laneRef(58))).toBe(work);
      // All five shell commands of the builder landed where the work was done.
      expect(new Set(folders)).toEqual(new Set([at]));
    }
  }, LIMIT);
});

describe("another child asks for the same step", () => {
  it("p4: a second session gets a different, new folder", async () => {
    const w = await world();
    const first = await folderFor(w, FIRST);
    writeFileSync(join(first, "half-done.txt"), "half\n");
    writeFileSync(join(first, "tracked.txt"), "half\n");
    const second = await folderFor(w, SECOND);
    expect(second).not.toBe(first);
    expect(newerCopy(first)).toBe(second);
    expect(newerCopy(second)).toBeNull();
    expect(existsSync(join(second, "half-done.txt"))).toBe(false);
    expect(git(second, "status", "--porcelain")).toBe("");
    expect(git(second, "rev-parse", "HEAD")).toBe(w.main);
  }, LIMIT);

  it("p5: the first session's report is refused as handed to a newer child, and the lane stays at Build", async () => {
    const w = await world();
    const first = await folderFor(w, FIRST);
    await folderFor(w, SECOND);
    writeFileSync(join(first, "page.txt"), "page\n");
    commitAll(first, "Add the page");
    const done = await built(w, FIRST, first);
    expect(done.code).not.toBe(0);
    expect(`${done.out}${done.err}`).toMatch(/newer child/);
    expect((await laneOf(58))._tag).toBe("Build");
  }, LIMIT);

  it("p8: the first session asking again gets its own old folder, and the second session's copy stays the newest", async () => {
    const w = await world();
    const first = await folderFor(w, FIRST);
    const second = await folderFor(w, SECOND);
    expect(await folderFor(w, FIRST)).toBe(first);
    expect(newerCopy(second)).toBeNull();
    expect(newerCopy(first)).toBe(second);
  }, LIMIT);

  it("p10: a caller with neither session id gets a different folder each time", async () => {
    const w = await world();
    const one = await folderFor(w, {});
    const two = await folderFor(w, {});
    expect(two).not.toBe(one);
  }, LIMIT);

  it("p11: the same Claude session id with different Codex thread ids gets a folder for each", async () => {
    const w = await world();
    const one = await folderFor(w, { claude: "session-parent", codex: "thread-one" });
    const two = await folderFor(w, { claude: "session-parent", codex: "thread-two" });
    expect(two).not.toBe(one);
  }, LIMIT);
});

describe("the same session asks for other work", () => {
  it("p6: at Fix, a session with a Build copy gets a new folder at the lane's head", async () => {
    const w = await world();
    const build = await folderFor(w, FIRST);
    writeFileSync(join(build, "page.txt"), "page\n");
    commitAll(build, "Add the page");
    const done = await built(w, FIRST, build);
    expect(done.code, done.err).toBe(0);
    const head = laneMovesOn(w, 58);
    const lane = await advance(58, { _tag: "CaughtUp", sha: head }, { _tag: "ChecksFailed", sha: head, output: "the page is empty" });
    expect(lane._tag).toBe("Fix");
    const fix = await folderFor(w, FIRST, 58, "Fix");
    expect(fix).not.toBe(build);
    expect(git(fix, "rev-parse", "HEAD")).toBe(head);
  }, LIMIT);

  it("p7: the same step of another issue gets a new folder for that issue", async () => {
    const w = await world();
    const first = await folderFor(w, FIRST, 58);
    const other = await folderFor(w, FIRST, 59);
    expect(other).not.toBe(first);
    expect(stepFolders(REPO, 58)).toEqual([first]);
    expect(stepFolders(REPO, 59)).toEqual([other]);
  }, LIMIT);

  it("p9: at task 2 of a split plan, the session that built task 1 gets a new folder with task 1's saved commits", async () => {
    const w = await world(TWO_TASKS);
    const one = await folderFor(w, FIRST);
    writeFileSync(join(one, "page.txt"), "page\n");
    const work = commitAll(one, "Add the page");
    const done = await built(w, FIRST, one);
    expect(done.code, done.err).toBe(0);
    const head = laneMovesOn(w, 58);
    const lane = await advance(58, { _tag: "CaughtUp", sha: head }, { _tag: "ChecksPassed", sha: head }, { _tag: "ReviewPassed", sha: head });
    expect(lane).toMatchObject({ _tag: "Build", task: 1 });
    const two = await folderFor(w, FIRST);
    expect(two).not.toBe(one);
    expect(newerCopy(one)).toBe(two);
    expect(newerCopy(two)).toBeNull();
    expect(git(two, "rev-parse", "HEAD")).toBe(head);
    expect(git(two, "rev-list", "HEAD").split("\n")).toContain(work);
    expect(readFileSync(join(two, "page.txt"), "utf8")).toBe("page\n");
  }, LIMIT);
});

describe("a session asks again in the middle of its work", () => {
  it("p12: the same folder is printed and its uncommitted changes are still there", async () => {
    const w = await world();
    const at = await folderFor(w, FIRST);
    writeFileSync(join(at, "tracked.txt"), "changed\n");
    writeFileSync(join(at, "new.txt"), "new\n");
    expect(await folderFor(w, FIRST)).toBe(at);
    expect(readFileSync(join(at, "tracked.txt"), "utf8")).toBe("changed\n");
    expect(readFileSync(join(at, "new.txt"), "utf8")).toBe("new\n");
  }, LIMIT);
});

const API: Repo = { owner: "acme", name: "api" };

/** A second project, acme/api, in the same çırak home, with issue 58 at Build. Answers its clone. */
const secondProject = async (w: World): Promise<string> => {
  const origin = join(w.dir, "github.com", "acme", "api.git");
  const clone = join(w.dir, "project-api");
  git(w.dir, "clone", "-q", "--bare", originIn(w.dir), origin);
  git(w.dir, "clone", "-q", origin, clone);
  await advanceIn(API, 58, { _tag: "Triaged", doneWhen: ["the page is there"] }, ONE_TASK, { _tag: "PlanApproved" });
  return clone;
};

const script = (path: string, ...lines: ReadonlyArray<string>) => {
  writeFileSync(path, ["#!/bin/sh", ...lines, ""].join("\n"));
  chmodSync(path, 0o755);
};

/** Shell lines that say hold `name` is reached, then wait for its release. They also end when the world's folder is gone. */
const holdHere = (w: World, name: string) => [
  `: > '${w.dir}/held-${name}'`,
  `while [ -d '${w.dir}' ] && [ ! -e '${w.dir}/release-${name}' ]; do sleep 0.05; done`,
];

/** The two fetches of a `cirak workspace` call: the first reads the committed settings, the second is for its copy. */
const FOR_THE_SETTINGS = 1;
const FOR_THE_COPY = 2;

/** Holds the given fetches from the project's origin, counted from 1 over all calls, each as the hold of its number. */
const holdFetches = (w: World, ...held: ReadonlyArray<number>) => {
  const pack = join(w.dir, "upload-pack");
  script(
    pack,
    `echo x >> '${w.dir}/fetches'`,
    `n=$(grep -c x '${w.dir}/fetches')`,
    ...held.flatMap((n) => [`if [ "$n" -eq ${n} ]; then`, ...holdHere(w, String(n)), "fi"]),
    'exec git-upload-pack "$@"',
  );
  git(w.clone, "config", "remote.origin.uploadpack", pack);
};

const fetches = (w: World) => readFileSync(join(w.dir, "fetches"), "utf8").trim().split("\n").length;

/** Holds the next copy of the project halfway: its files are there, and it is not marked as anyone's yet. */
const holdCopy = (w: World) => script(join(w.clone, ".git", "hooks", "post-checkout"), ...holdHere(w, "copy"));

/** Starts `call` and waits until it reaches hold `name`. Answers what releases it and waits for its end. */
const startHeld = async (w: World, name: string, call: () => Promise<Ran>): Promise<() => Promise<Ran>> => {
  let ended = false;
  const running = call().finally(() => (ended = true));
  while (!ended && !existsSync(join(w.dir, `held-${name}`))) await new Promise((next) => setTimeout(next, 20));
  expect(ended, "the call ended without being held").toBe(false);
  return () => {
    const early = ended;
    writeFileSync(join(w.dir, `release-${name}`), "");
    return running.finally(() => expect(early, "the held call ended too early").toBe(false));
  };
};

/** Runs `meanwhile` while `call` is held at `name`; it must end first. Then releases the call and answers it. */
const whileHeld = async (w: World, name: string, call: () => Promise<Ran>, meanwhile: () => Promise<void>): Promise<Ran> => {
  const release = await startHeld(w, name, call);
  try {
    await meanwhile();
  } catch (error) {
    await release().catch(() => undefined);
    throw error;
  }
  return release();
};

describe("another lane's call hangs (#153)", () => {
  it("p13: a fetch held in one project does not stop a copy in another project", async () => {
    const w = await world();
    const api = await secondProject(w);
    holdFetches(w, FOR_THE_COPY);
    const held = await whileHeld(w, String(FOR_THE_COPY), () => ask(w, FIRST), async () => {
      const at = printed(await cirak(w, SECOND, api, "workspace", "--repo", "acme/api", "--issue", "58", "--step", "Build"));
      expect(stepFolders(API, 58)).toEqual([at]);
      expect(stepFolders(REPO, 58)).toEqual([]);
    });
    expect(stepFolders(REPO, 58)).toEqual([printed(held)]);
    // The fetch held was the call's last, the one for its copy.
    expect(fetches(w)).toBe(FOR_THE_COPY);
  }, LIMIT);

  it("p14: a fetch held for one issue does not stop a copy for another issue of the same project", async () => {
    const w = await world();
    holdFetches(w, FOR_THE_COPY);
    const held = await whileHeld(w, String(FOR_THE_COPY), () => ask(w, FIRST, 58), async () => {
      const at = await folderFor(w, SECOND, 59);
      expect(stepFolders(REPO, 59)).toEqual([at]);
      expect(stepFolders(REPO, 58)).toEqual([]);
    });
    expect(stepFolders(REPO, 58)).toEqual([printed(held)]);
    expect(fetches(w)).toBe(2 * FOR_THE_COPY);
  }, LIMIT);

  it("p15: a session gets its own copy back while another lane's copy is held halfway", async () => {
    const w = await world();
    const own = await folderFor(w, FIRST, 58);
    holdCopy(w);
    const held = await whileHeld(w, "copy", () => ask(w, SECOND, 59), async () => {
      expect(await folderFor(w, FIRST, 58)).toBe(own);
    });
    expect(stepFolders(REPO, 59)).toEqual([printed(held)]);
  }, LIMIT);
});

describe("the default branch has just moved (#153)", () => {
  it("p16: five calls at once all succeed and print the only copy on disk, at the new tip", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const w = await world();
      const seed = join(w.dir, "seed");
      writeFileSync(join(seed, "tracked.txt"), "moved\n");
      const moved = commitAll(seed, "Move main");
      git(seed, "push", "-q", originIn(w.dir), "main");
      const folders = (await fiveAtOnce(w, FIRST)).map(printed);
      expect(folders).toHaveLength(5);
      expect(copies(w)).toEqual([...new Set(folders)]);
      expect(copies(w)).toHaveLength(1);
      expect(git(folders[0]!, "rev-parse", "HEAD")).toBe(moved);
    }
  }, LIMIT);
});

describe("an older call wakes up after the step was handed on (#166)", () => {
  /** Holds the first session's call at its fetch `at`, gives the second session a copy, and releases the first. */
  const overtaken = async (w: World, at: number, inCopy: (copy: string) => void = () => {}) => {
    holdFetches(w, at);
    let copy = "";
    const older = await whileHeld(w, String(at), () => ask(w, FIRST), async () => {
      copy = await folderFor(w, SECOND);
      inCopy(copy);
    });
    return { older, copy };
  };

  for (const [name, at] of [["settings fetch", FOR_THE_SETTINGS], ["copy's fetch", FOR_THE_COPY]] as const) {
    it(`p17: held at its ${name}, it does not take the step: the newer session's report is accepted`, async () => {
      const w = await world();
      const { copy } = await overtaken(w, at);
      writeFileSync(join(copy, "page.txt"), "page\n");
      const work = commitAll(copy, "Add the page");
      const done = await built(w, SECOND, copy);
      expect(done.code, done.err).toBe(0);
      expect((await laneOf(58))._tag).not.toBe("Build");
      expect(git(w.clone, "rev-parse", laneRef(58))).toBe(work);
    }, LIMIT);

    it(`p18: held at its ${name}, it is told the step was handed on, and makes no copy`, async () => {
      const w = await world();
      const { older, copy } = await overtaken(w, at);
      expect(older.code).toBe(1);
      expect(`${older.out}${older.err}`).toContain(handedOn(copy));
      expect(copies(w)).toEqual([copy]);
      expect(stepFolders(REPO, 58)).toEqual([copy]);
    }, LIMIT);
  }

  it("p19: a process in the newer session's copy keeps running", async () => {
    const w = await world();
    let running: ChildProcess | undefined;
    try {
      await overtaken(w, FOR_THE_COPY, (copy) => {
        running = spawn("sleep", ["100"], { cwd: copy, stdio: "ignore" });
      });
      // A stopped process is seen here only once this process has heard of its end.
      await new Promise((next) => setTimeout(next, 200));
      expect(running?.pid).toBeDefined();
      expect([running?.exitCode, running?.signalCode]).toEqual([null, null]);
    } finally {
      running?.kill("SIGKILL");
    }
  }, LIMIT);

  it("p20: a later call still gets the step when the older one's copy is made first", async () => {
    const w = await world();
    // The older call makes fetches 1 and 2, the later one 3 and 4: each is held at the one for its copy.
    holdFetches(w, 2, 4);
    const releaseOlder = await startHeld(w, "2", () => ask(w, FIRST));
    const releaseLater = await startHeld(w, "4", () => ask(w, SECOND));
    const older = printed(await releaseOlder());
    const later = printed(await releaseLater());
    expect(later).not.toBe(older);
    expect(newerCopy(older)).toBe(later);
    expect(newerCopy(later)).toBeNull();
  }, LIMIT);

  it("p21: only a copy of this repo's step from a call that started later refuses, also with no session id", async () => {
    const w = await world();
    const make = (repo: Repo, startedAt?: number) => workspace(w.clone, repo, 7, "Build", { _tag: "Default" }, undefined, startedAt);
    const first = make(REPO, 1000);
    const same = make(REPO, 1000);
    expect(newerCopy(first)).toBe(same);
    expect(() => make(REPO, 999)).toThrow(handedOn(same));
    expect(stepFolders(REPO, 7)).toHaveLength(2);
    // With no start time a call is never refused, and its copy refuses nobody.
    const unmarked = make(REPO);
    expect(newerCopy(make(REPO, 1000))).toBeNull();
    expect(newerCopy(unmarked)).not.toBeNull();
    // `a-b/c` and `a/b-c` share their folder names, not their steps.
    make({ owner: "a-b", name: "c" }, 1000);
    expect(newerCopy(make({ owner: "a", name: "b-c" }, 999))).toBeNull();
  }, LIMIT);
});
