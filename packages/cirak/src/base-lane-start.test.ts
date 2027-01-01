import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean, type LeanAsk } from "./lean.ts";
import { type Place, workspace } from "./local.ts";
import { Store, testLayer } from "./store.ts";
import * as Work from "./work.ts";

// Lanes on another branch (issue #139). Git is real, with a bare origin; GitHub and the model are stand-ins.
// The files for tasks 2 and 3 import this world.

const repo: Repo = { owner: "acme", name: "web" };
export const LOW = "cirak-139";
export const BASE_PR = 5;
let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-base-"));
  vi.stubEnv("CIRAK_HOME", join(dir, "cirak-home"));
  vi.stubEnv("HOME", join(dir, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

export const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (at: string, files: Readonly<Record<string, string>>) => {
  for (const [file, text] of Object.entries(files)) writeFileSync(join(at, file), text);
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", `Change ${Object.keys(files).join(", ")}`);
};
const identify = (at: string) => {
  for (const [key, value] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"]] as const) sh(at, "config", key, value);
};

type Pr = { branch: string; base: string; state: "open" | "closed" | "merged"; merged: string | null; head?: string };

/** `low` leaves main and adds two files; then main moves on. */
export const world = (ask = true, low = LOW, name = "w") => {
  const at = join(dir, name);
  mkdirSync(join(at, "github.com", "acme"), { recursive: true });
  const origin = join(at, "github.com", "acme", "web.git");
  const ada = join(at, "ada");
  const root = join(at, "root");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, ada], { stdio: "ignore" });
  identify(ada);
  const tip = (branch: string) => sh(origin, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);
  const push = (branch: string, files: Readonly<Record<string, string>>, from = branch) => {
    if (from !== "") {
      sh(ada, "fetch", "-q", "origin");
      sh(ada, "checkout", "-q", "--detach", `origin/${from}`);
    }
    commit(ada, files);
    sh(ada, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    return tip(branch);
  };
  push("main", { "main.ts": "first\n" }, "");
  push(low, { "low.ts": "one lower\ntwo lower\nthree lower\n" }, "main");
  push(low, { "second.ts": "second lower\n" });
  push("main", { "moved.ts": "main moved\n" });
  execFileSync("git", ["clone", "-q", origin, root]);
  identify(root);
  const config: Config = {
    ...defaults,
    prefix: "",
    github: "none",
    install: [],
    rounds: 3,
    checks: [{ name: "sound", run: ["sh", "-c", "! test -f broken.ts && ! { test -f late.ts && test -f clash.ts; }"] }],
    ship: { ...defaults.ship, ask },
    mutation: { ...defaults.mutation, on: false },
  };

  const prs = new Map<number, Pr>([[BASE_PR, { branch: low, base: "main", state: "open", merged: null }]]);
  const link = (n: number, branch: string) => sh(origin, "symbolic-ref", `refs/pull/${n}/head`, `refs/heads/${branch}`);
  link(BASE_PR, low);
  const assigned = new Map<number, ReadonlyArray<string>>();
  const log: Array<{ what: string; issue?: number; text?: string; into?: string; head?: string }> = [];
  const prompts: Array<string> = [];
  /** Ends a PR as GitHub does: its head stays readable after its branch is gone. */
  const end = (n: number, state: "closed" | "merged", merged: string | null, gone = false) => {
    const pr = prs.get(n)!;
    const head = tip(pr.branch);
    sh(origin, "symbolic-ref", "--delete", `refs/pull/${n}/head`);
    sh(origin, "update-ref", `refs/pull/${n}/head`, head);
    prs.set(n, { ...pr, state, merged, head });
    if (gone) sh(ada, "push", "-q", "origin", "--delete", pr.branch);
  };
  const land = (n: number, how: "merge" | "squash" = "merge", gone = false) => {
    const pr = prs.get(n)!;
    sh(ada, "fetch", "-q", "origin");
    sh(ada, "checkout", "-q", "--detach", `origin/${pr.base}`);
    if (how === "squash") {
      sh(ada, "merge", "-q", "--squash", `origin/${pr.branch}`);
      sh(ada, "commit", "-q", "-m", "Squashed");
    } else sh(ada, "merge", "-q", "--no-ff", "--no-edit", `origin/${pr.branch}`);
    sh(ada, "push", "-q", "origin", `HEAD:refs/heads/${pr.base}`);
    const sha = sh(ada, "rev-parse", "HEAD");
    end(n, "merged", sha, gone);
    return sha;
  };
  const hooks = { opened: (_pr: number): void => {} };
  const did = (f: () => void) => Effect.sync(f);
  const forge = Forge.of({
    login: () => Effect.succeed("bora"),
    canonical: (r: Repo) => Effect.succeed(r),
    defaultBranch: () => Effect.succeed("main"),
    isPublic: () => Effect.succeed(false),
    issue: () => Effect.succeed({ title: "Posts", body: "Posts work", open: true, url: "https://github.com/acme/web/issues/142", comments: [] }),
    branches: () =>
      Effect.sync(() => sh(origin, "for-each-ref", "--format=%(refname:strip=2) %(objectname)", "refs/heads").split("\n").map((l) => ({ name: l.split(" ")[0]!, sha: l.split(" ")[1]! }))),
    assignees: (_: Repo, n: number) => Effect.sync(() => assigned.get(n) ?? []),
    assign: (_: Repo, n: number, login: string) => did(() => void assigned.set(n, [login])),
    unassign: (_: Repo, n: number) => did(() => void assigned.set(n, [])),
    comment: (_: Repo, issue: number, text: string) => Effect.sync(() => (log.push({ what: "comment", issue, text }), { url: "https://github.com/c" })),
    setLabel: () => Effect.void,
    closeIssue: (_: Repo, issue: number) => did(() => void log.push({ what: "closeIssue", issue })),
    postStatus: () => Effect.void,
    editPr: () => Effect.void,
    prFor: (_: Repo, head: string) => Effect.sync(() => [...prs].find(([, p]) => p.branch === head && p.state === "open")?.[0] ?? null),
    newestPrFrom: (_: Repo, head: string) =>
      Effect.sync(() => {
        const found = [...prs].findLast(([, p]) => p.branch === head);
        return found ? { number: found[0], state: found[1].state, into: found[1].base } : null;
      }),
    retargetPr: (_: Repo, n: number, base: string) => did(() => void prs.set(n, { ...prs.get(n)!, base })),
    openPr: (_: Repo, pr: { readonly head: string; readonly base: string }) =>
      Effect.sync(() => {
        const n = 20 + prs.size;
        prs.set(n, { branch: pr.head, base: pr.base, state: "open", merged: null });
        link(n, pr.head);
        hooks.opened(n);
        return n;
      }),
    pr: (_: Repo, n: number) =>
      Effect.sync(() => {
        const p = prs.get(n)!;
        return { url: `https://github.com/acme/web/pull/${n}`, head: p.head ?? tip(p.branch), branch: p.branch, state: p.state, merged: p.merged, base: p.base };
      }),
    merge: (_: Repo, { pr }: { readonly pr: number }) =>
      Effect.sync(() => {
        const { base, branch } = prs.get(pr)!;
        log.push({ what: "merge", into: base, head: tip(branch) });
        return land(pr);
      }),
    reviews: () => Effect.succeed([]),
    checkRuns: () => Effect.succeed([]),
  } as unknown as Forge["Service"]);
  const lean = Lean.of({
    run: (ask: LeanAsk) => {
      prompts.push(ask.prompt);
      const form = JSON.stringify(ask.form).includes('"rows"')
        ? { rows: [{ id: "c1", grade: "pass", where: [{ file: "own.ts", first: 1, last: 1 }], says: "read it", limit: null }], findings: [], skipped: [], gaps: [] }
        : { stuck: null, files: [{ path: "AGENTS.md", text: "Be kind.\n" }] };
      return Effect.succeed({ session: "s", form, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, usd: 0 });
    },
  } as unknown as Lean["Service"]);

  const target = (issue = 142): Work.Target => ({ repo, issue, root, config });
  const read = (issue = 142) => Effect.flatMap(Store, (s) => s.read(repo, issue, rulesOf(config)));
  const begin = (base?: string, issue = 142) => Work.start(target(issue), "op", { operator: false, issue: null, ...(base !== undefined && { base }) });
  const keep = (issue: number, ...events: ReadonlyArray<Event>) =>
    Effect.gen(function* () {
      for (const event of events) yield* (yield* Store).append(repo, issue, yield* read(issue), event, rulesOf(config));
    });
  /** The copy the current step gets. Before the build there is no `placeFor`, and every first copy is at the default. */
  const copy = (issue = 142) =>
    Effect.gen(function* () {
      const kept = yield* read(issue);
      const place: Place = Work.placeFor === undefined ? { _tag: "Default" } : Work.placeFor(target(issue), kept);
      return workspace(root, repo, issue, kept.lane._tag, place);
    });
  const planned = (issue = 142) => keep(issue, { _tag: "Triaged", doneWhen: ["posts work"] }, { _tag: "Planned", plan: "Do the posts" }, { _tag: "PlanApproved" });
  /** Starts a lane and builds `files` on it. Answers the commit its copy started at. */
  const build = (base: string | undefined, files: Readonly<Record<string, string>> = { "own.ts": "own work\n" }, issue = 142) =>
    Effect.gen(function* () {
      yield* begin(base, issue);
      yield* planned(issue);
      const at = yield* copy(issue);
      const from = sh(at, "rev-parse", "HEAD");
      commit(at, files);
      yield* Work.built(target(issue), at, { summary: "Done", deviations: [], notes: [], disputes: [] } as unknown as Parameters<typeof Work.built>[2]);
      return from;
    });
  const next = (issue = 142) => Work.next(target(issue));
  const run = <A>(use: Effect.Effect<A, unknown, Store | Forge | Lean>): Promise<A> =>
    Effect.runPromise(
      use.pipe(
        Effect.provideService(Forge, forge),
        Effect.provideService(Lean, lean),
        Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
      ) as Effect.Effect<A, unknown>,
    );
  const work = () => [...prs.values()].find((p) => p.branch === "cirak-142");
  return { at, origin, root, tip, push, prs, assigned, log, prompts, hooks, end, land, read, begin, keep, copy, planned, build, next, run, work };
};

/** Why a start was refused, or null when it was not. */
const refusal = <R>(use: Effect.Effect<unknown, unknown, R>) =>
  use.pipe(Effect.match({ onSuccess: () => null, onFailure: (e) => String((e as { readonly why?: unknown }).why) }));

describe("a lane on another branch: start, build, check and review", { timeout: 120_000 }, () => {
  it("p1: the record names the base branch and its tip", async () => {
    const w = world();
    const { events } = await w.run(Effect.andThen(w.begin(LOW), w.read()));
    expect(events.find((e) => e._tag === "Started")).toMatchObject({ base: { branch: LOW, sha: w.tip(LOW) } });
    expect(Work.baseOf(events)).toBe(LOW);
  });

  it("p2: a base GitHub does not have is refused in one line, and nothing changes", async () => {
    const w = world();
    const [why, { events }] = await w.run(Effect.all([refusal(w.begin("cirak-193")), w.read()]));
    expect(why).toContain("cirak-193");
    expect(why).not.toContain("\n");
    expect(w.assigned.get(142) ?? []).toEqual([]);
    expect(events).toEqual([]);
  });

  it("p3: --base with --continue is refused in one line that says to give only one", () => {
    const w = world();
    const fake = join(w.at, "github.mjs");
    writeFileSync(fake, `globalThis.fetch = async (input) => {
  const found = new URL(typeof input === "string" ? input : (input.url ?? String(input))).pathname === "/repos/acme/web";
  return new Response(JSON.stringify(found ? { full_name: "acme/web", default_branch: "main", private: true } : { message: "Not Found" }), { status: found ? 200 : 404, headers: { "content-type": "application/json" } });
};`);
    const bin = fileURLToPath(new URL("./bin.ts", import.meta.url));
    const done = spawnSync(process.execPath, [bin, "operator", "--repo", "acme/web", "--issue", "142", "--base", LOW, "--continue", "cirak-142"], {
      cwd: w.root,
      encoding: "utf8",
      env: { ...process.env, XDG_CONFIG_HOME: join(w.at, "xdg"), GITHUB_TOKEN: "not-a-real-token", NODE_OPTIONS: `--import=${pathToFileURL(fake).href}` },
    });
    expect(done.status).not.toBe(0);
    const lines = `${done.stdout}\n${done.stderr}`.split("\n").filter((l) => l.includes("--base") && l.includes("--continue"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/\b(one|both|either|together)\b/i);
  });

  it("p4: a base for a lane that has steps is refused, and the lane keeps its base", async () => {
    for (const first of [LOW, undefined]) {
      const w = world(true, LOW, String(first));
      w.push("other", { "other.ts": "other\n" }, "main");
      const [why, { events }] = await w.run(
        Effect.gen(function* () {
          yield* w.begin(first);
          yield* w.planned();
          return [yield* refusal(w.begin("other")), yield* w.read()] as const;
        }),
      );
      expect(why).not.toBeNull();
      expect(why).not.toContain("\n");
      expect(Work.baseOf(events)).toBe(first ?? null);
    }
  });

  it("p5: the printed command to start fresh keeps --base", async () => {
    const w = world();
    w.push("cirak-142", { "early.ts": "early\n" }, "main");
    const why = await w.run(refusal(w.begin(LOW)));
    expect(/`([^`]*--fresh[^`]*)`/.exec(why ?? "")?.[1]).toContain(`--base ${LOW}`);
  });

  it("p6: the first build's copy is at the base branch's tip", async () => {
    const w = world();
    expect(await w.run(w.build(LOW))).toBe(w.tip(LOW));
  });

  it("p7: lanes that take turns are each compared with their own base", async () => {
    const w = world();
    await w.run(Effect.gen(function* () {
      yield* w.build(LOW);
      yield* w.build(undefined, { "own.ts": "plain work\n" }, 143);
      yield* w.next(142);
      yield* w.next(143);
    }));
    expect(w.prompts).toHaveLength(2);
    for (const prompt of w.prompts) for (const other of ["two lower", "main moved"]) expect(prompt).not.toContain(other);
    expect(w.prompts[0]).toContain("own work");
    expect(w.prompts[1]).toContain("plain work");
    // Now a check that is red on the one base only.
    w.push(LOW, { "broken.ts": "broken\n" });
    const [upper, plain] = await w.run(Effect.gen(function* () {
      yield* w.build(LOW, { "own.ts": "more\n" }, 144);
      yield* w.build(undefined, { "broken.ts": "mine\n" }, 145);
      yield* w.next(144);
      yield* w.next(145);
      return [(yield* w.read(144)).lane, (yield* w.read(145)).lane] as const;
    }));
    expect(upper._tag).toBe("Parked");
    expect(plain._tag).toBe("Fix");
  });

  it("p8: the reviewer is sent the lane's own changes and none of its base's", async () => {
    const w = world();
    await w.run(Effect.andThen(w.build(LOW), w.next()));
    expect(w.prompts).toHaveLength(1);
    expect(w.prompts[0]).toContain("own work");
    for (const theirs of ["low.ts", "two lower", "second lower"]) expect(w.prompts[0]).not.toContain(theirs);
  });

  it("p9: a new commit on the base is taken in, and the checks run on both", async () => {
    const w = world();
    const { events } = await w.run(Effect.gen(function* () {
      yield* w.build(LOW, { "clash.ts": "clash\n" });
      w.push(LOW, { "late.ts": "late\n" });
      yield* w.next();
      return yield* w.read();
    }));
    // The check is red only where both files are.
    const failed = events.find((e) => e._tag === "ChecksFailed");
    expect(failed, events.map((e) => e._tag).join()).toBeDefined();
    if (failed?._tag === "ChecksFailed") expect(sh(w.root, "merge-base", w.tip(LOW), failed.sha)).toBe(w.tip(LOW));
  });

  it("p10: a check that is red on the base too stops the lane and names the base", async () => {
    const w = world();
    w.push(LOW, { "broken.ts": "broken\n" });
    const { lane } = await w.run(w.build(LOW).pipe(Effect.andThen(w.next()), Effect.andThen(w.read())));
    expect(lane._tag).toBe("Parked");
    if (lane._tag !== "Parked") return;
    expect(lane.reason).toContain(LOW);
    expect(lane.reason).toMatch(/\bred\b/i);
  });

  it("p11: the merge command in the fixer's brief merges the base's tip", async () => {
    const w = world();
    const [step, at] = await w.run(Effect.gen(function* () {
      yield* w.build(LOW, { "low.ts": "one lower\ntwo upper\nthree lower\n" });
      w.push(LOW, { "low.ts": "one lower\ntwo again\nthree lower\n" });
      const step = yield* w.next();
      return [step, step.step === "Fix" ? yield* w.copy() : ""] as const;
    }));
    expect(step.step).toBe("Fix");
    const command = step.mover === "agent" ? /`git (merge [^`]+)`/.exec(step.brief)?.[1] : undefined;
    expect(command).toBeDefined();
    spawnSync("git", ["-C", at, ...command!.split(" ")]);
    expect(sh(at, "rev-parse", "MERGE_HEAD")).toBe(w.tip(LOW));
  });

  it("p12: a lane without a base starts at the default branch's tip, and its PR goes there", async () => {
    const w = world();
    const from = await w.run(w.build(undefined).pipe(Effect.tap(() => w.next())));
    expect(from).toBe(w.tip("main"));
    expect(w.work()?.base).toBe("main");
  });
});
