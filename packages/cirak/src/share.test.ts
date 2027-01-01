import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Lean } from "./lean.ts";
import { laneRef, saveLane } from "./local.ts";
import { share } from "./share.ts";
import { Store, testLayer } from "./store.ts";
import { start, type Target } from "./work.ts";

// Sharing a lane's saved commits (issue #181). Git and the checks are real, with a bare origin. GitHub is a stand-in that
// reads its branches from that origin. Each person has a clone, a home and a ledger of their own.

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 8;
const BRANCH = "cirak-8";
const ADA = "ada-first";
const BORA = "bora-second";
const SECRET = "not-a-real-secret";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-share-"));
  vi.stubEnv("HOME", join(dir, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const commit = (at: string, file: string, text = file): string => {
  writeFileSync(join(at, file), text);
  sh(at, "add", "-A");
  sh(at, "commit", "-q", "-m", `${file}: ${text.length}`);
  return sh(at, "rev-parse", "HEAD");
};

const config: Config = {
  ...defaults,
  prefix: "",
  github: "none",
  install: [],
  // Like this repo's own check, it reads only the files at one commit.
  checks: [{ name: "gitleaks", run: ["sh", "-c", `! grep -q ${SECRET} *.txt`] }],
  mutation: { ...defaults.mutation, on: false },
};

/** An origin with main. Ada's clone has `texts` saved on the lane: one commit each, of the same file. */
const world = (texts: ReadonlyArray<string> = ["one", "two"]) => {
  const origin = join(dir, "origin.git");
  const clone = (name: string): string => {
    const root = join(dir, name);
    execFileSync("git", ["clone", "-q", origin, root]);
    sh(root, "config", "user.email", "t@t");
    sh(root, "config", "user.name", "t");
    sh(root, "config", "commit.gpgsign", "false");
    return root;
  };
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const ada = clone("ada");
  sh(ada, "checkout", "-q", "-B", "main");
  commit(ada, "main.txt");
  sh(ada, "push", "-q", "origin", "main");
  sh(ada, "checkout", "-q", "--detach");
  let saved = "";
  for (const text of texts) saved = commit(ada, "work.txt", text);
  sh(ada, "checkout", "-q", "main");
  saveLane(ada, { issue: ISSUE, branch: BRANCH, published: false }, saved);
  return {
    origin,
    ada,
    clone,
    saved,
    /** Every branch on origin but main, with its commit. */
    shared: (): ReadonlyArray<string> =>
      sh(origin, "for-each-ref", "--format=%(refname:strip=2) %(objectname)", "refs/heads")
        .split(String.fromCharCode(10))
        .filter((line) => !line.startsWith("main ")),
  };
};
type World = ReturnType<typeof world>;

/** One GitHub for everyone; `as` is how one person's çırak sees it. */
const github = (w: World, { isPublic = false, assigned = [ADA] }: { readonly isPublic?: boolean; readonly assigned?: ReadonlyArray<string> } = {}) => {
  let assignees = [...assigned];
  const opened: Array<string> = [];
  const as = (login: string) =>
    Forge.of({
      login: () => Effect.succeed(login),
      canonical: (r: Repo) => Effect.succeed(r),
      defaultBranch: () => Effect.succeed("main"),
      issue: () => Effect.succeed({ title: "Work", body: "Work", open: true, url: "https://github.com/o/r/issues/8", comments: [] }),
      issueEnd: () => Effect.succeed({ open: true, merged: null }),
      branches: () =>
        Effect.sync(() =>
          sh(w.origin, "for-each-ref", "--format=%(refname:strip=2) %(objectname)", "refs/heads")
            .split(String.fromCharCode(10))
            .map((line) => ({ name: line.split(" ")[0]!, sha: line.split(" ")[1]! })),
        ),
      isPublic: () => Effect.succeed(isPublic),
      assignees: () => Effect.sync(() => [...assignees]),
      assign: (_: Repo, __: number, who: string) => Effect.sync(() => void (assignees = [...new Set([...assignees, who])])),
      unassign: (_: Repo, __: number, logins: ReadonlyArray<string>) => Effect.sync(() => void (assignees = assignees.filter((a) => !logins.includes(a)))),
      comment: () => Effect.succeed({ url: "https://github.com/o/r/issues/8#issuecomment-1" }),
      setLabel: () => Effect.void,
      openPrs: () => Effect.succeed([]),
      prFor: () => Effect.succeed(null),
      openPr: (_: Repo, pr: { readonly head: string }) => Effect.sync(() => 20 + opened.push(pr.head)),
    } as unknown as Forge["Service"]);
  return { as, opened };
};

/** Runs `use` on the machine of `login`, with a home and a ledger of its own. */
const onMachine = <A>(hub: ReturnType<typeof github>, login: string, use: Effect.Effect<A, unknown, Store | Forge | Lean>): Promise<A> => {
  vi.stubEnv("CIRAK_HOME", join(dir, `cirak-home-${login}`));
  return Effect.runPromise(
    use.pipe(
      Effect.provideService(Forge, hub.as(login)),
      Effect.provideService(Lean, {} as Lean["Service"]),
      Effect.provide(Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]))),
    ) as Effect.Effect<A, unknown>,
  );
};

const BUILT: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["it works"] },
  { _tag: "Planned", plan: "Do the work" },
  { _tag: "PlanApproved" },
  { _tag: "Built", summary: "Did the work" },
];

/** Ada shares a lane that holds `events`. Answers what the command said, or the refusal's line. */
const adaShares = (
  w: World,
  hub: ReturnType<typeof github>,
  { publicOk = false, events = BUILT, used = config }: { readonly publicOk?: boolean; readonly events?: ReadonlyArray<Event>; readonly used?: Config } = {},
) =>
  onMachine(
    hub,
    ADA,
    Effect.gen(function* () {
      const store = yield* Store;
      const rules = rulesOf(used);
      for (const event of events) yield* store.append(repo, ISSUE, yield* store.read(repo, ISSUE, rules), event, rules);
      const step = (yield* store.read(repo, ISSUE, rules)).lane._tag;
      const got = yield* share({ repo, issue: ISSUE, root: w.ada, config: used }, publicOk).pipe(Effect.result);
      return got._tag === "Success" ? { step, ...got.success, refusal: null } : { step, pushed: false, said: "", refusal: String(got.failure.message) };
    }),
  );

describe("cirak share", { timeout: 120_000 }, () => {
  it("p19: in a private repo whose secret check passes, the saved commits are on the lane's branch and no PR is opened", async () => {
    const w = world();
    const hub = github(w);
    expect(await adaShares(w, hub)).toMatchObject({ refusal: null, pushed: true });
    expect(w.shared()).toEqual([`${BRANCH} ${w.saved}`]);
    expect(hub.opened).toEqual([]);
  });

  it("p20: in a public repo without --public, nothing is pushed, and it warns and gives the command", async () => {
    const w = world();
    const got = await adaShares(w, github(w, { isPublic: true }));
    expect(got).toMatchObject({ refusal: null, pushed: false });
    expect(got.said).toMatch(/anyone|anybody|everyone/i);
    expect(got.said).toMatch(/cirak share .*--public/);
    expect(got.said).toContain(String(ISSUE));
    expect(w.shared()).toEqual([]);
  });

  it("p21: with no gitleaks check it is refused with that reason, and nothing is pushed", async () => {
    const w = world();
    const got = await adaShares(w, github(w), { used: { ...config, checks: [{ name: "ok", run: ["true"] }] } });
    expect(got.refusal).toMatch(/gitleaks/i);
    expect(w.shared()).toEqual([]);
  });

  it("p22: a secret in an earlier commit that a later one removes is refused, and nothing is pushed", async () => {
    const w = world(["one", SECRET, "three"]);
    const got = await adaShares(w, github(w));
    expect(got.refusal, "sharing is refused").not.toBeNull();
    expect(w.shared()).toEqual([]);
  });

  it("p23: after someone else took the issue it is refused with who has it, and nothing is pushed", async () => {
    const w = world();
    const got = await adaShares(w, github(w, { assigned: [BORA] }));
    expect(got.refusal).toContain(BORA);
    expect(w.shared()).toEqual([]);
  });

  it("p24: while the first tests wait for a yes it is refused with that reason, and nothing is pushed", async () => {
    const w = world();
    const got = await adaShares(w, github(w), {
      used: { ...config, tests: { ...defaults.tests, run: ["true"] } },
      events: [
        { _tag: "Triaged", doneWhen: ["it works"] },
        {
          _tag: "Planned",
          plan: "Do the work",
          properties: [{ id: "p1", when: "it runs", result: "it works", why: "else it is broken", behavior: "new", code: [] }],
        },
        { _tag: "PlanApproved" },
        {
          _tag: "TestsWritten",
          sha: w.saved,
          files: ["work.txt"],
          checked: [{ property: "p1", result: "green" }],
          found: [{ property: "p1", for: "already_passes" }],
        },
      ],
    });
    expect(got.step).toBe("AwaitTestsOk");
    expect(got.refusal).toMatch(/tests/i);
    expect(w.shared()).toEqual([]);
  });

  it("p26: a teammate is offered the shared branch, and a lane that continues has the shared commits saved", async () => {
    const w = world();
    const hub = github(w, { isPublic: true });
    expect(await adaShares(w, hub, { publicOk: true })).toMatchObject({ refusal: null, pushed: true });
    const root = w.clone("bora");
    const t: Target = { repo, issue: ISSUE, root, config };
    const { offer, events } = await onMachine(
      hub,
      BORA,
      Effect.gen(function* () {
        const asked = yield* start(t, "bora-operator", { operator: false, issue: [ADA] }).pipe(Effect.result);
        yield* start(t, "bora-operator", { operator: false, issue: [ADA], work: { continue: BRANCH } });
        const { events } = yield* (yield* Store).read(repo, ISSUE, rulesOf(config));
        return { offer: asked._tag === "Failure" ? asked.failure.why : null, events };
      }),
    );
    expect(offer).toContain(`--continue ${BRANCH}`);
    expect(events.find((e) => e._tag === "Started")).toMatchObject({ branch: BRANCH, from: { sha: w.saved, pr: null } });
    expect(sh(root, "rev-parse", laneRef(ISSUE))).toBe(w.saved);
  });
});
