import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaults, rulesOf } from "./config.ts";
import { Forge, ForgeError, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Store, StoreError, testLayer } from "./store.ts";
import { claim, start, type Target } from "./work.ts";

// A refused start leaves the issue as it was, or says what may be left on it (issue #156). The store is the real one, in
// memory; GitHub is a stand-in whose calls can fail.

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 146;
const ME = "ada-signed-in";
const BORA = "bora-other";
const CEM = "cem-third";
const OPERATOR = "new-operator";
const EARLIER = "earlier-operator";

type Take = { readonly operator: boolean; readonly issue: ReadonlyArray<string> | null };
const PLAIN: Take = { operator: false, issue: null };
const takeFrom = (...issue: ReadonlyArray<string>): Take => ({ operator: false, issue });

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-start-failures-"));
  vi.stubEnv("CIRAK_HOME", join(dir, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

type Call = "read" | "assign" | "unassign" | "comment";
/** Why this call fails, given the calls made before it; null: it works. */
type Fails = (call: Call, before: ReadonlyArray<Call>) => string | null;

/**
 * GitHub with one issue. An assign call that fails is applied all the same: only its reply is lost. Any other call that
 * fails changes nothing.
 */
const github = (assigned: ReadonlyArray<string>, fails: Fails = () => null) => {
  let assignees = [...assigned];
  const comments: Array<string> = [];
  const calls: Array<Call> = [];
  /** Every call that asks GitHub to change the issue, also one that failed. */
  const writes: Array<string> = [];
  /** Answers one call: `apply` runs when it works. */
  const answer = <A>(call: Call, n: number, apply: () => A): Effect.Effect<A, ForgeError> =>
    Effect.suspend(() => {
      if (n !== ISSUE) throw new Error(`a call on #${n}, not on #${ISSUE}`);
      const why = fails(call, [...calls]);
      calls.push(call);
      return why === null ? Effect.succeed(apply()) : Effect.fail(new ForgeError({ operation: call, why }));
    });
  const otherWrite = (name: string) => () => Effect.sync(() => void writes.push(name));
  const forge = Forge.of({
    login: () => Effect.succeed(ME),
    canonical: (r: Repo) => Effect.succeed(r),
    issue: () =>
      Effect.succeed({ title: "Claim an issue", body: "the body", open: true, url: `https://github.com/o/r/issues/${ISSUE}`, comments: [] }),
    assignees: (_: Repo, n: number) => answer("read", n, () => [...assignees]),
    assign: (_: Repo, n: number, login: string) =>
      Effect.suspend(() => {
        writes.push(`assign ${login}`);
        if (!assignees.some((a) => same(a, login))) assignees.push(login);
        return answer("assign", n, () => undefined);
      }),
    unassign: (_: Repo, n: number, logins: ReadonlyArray<string>) =>
      Effect.suspend(() => {
        writes.push(`unassign ${logins.join(", ")}`);
        return answer("unassign", n, () => {
          assignees = assignees.filter((a) => !logins.some((l) => same(a, l)));
        });
      }),
    comment: (_: Repo, n: number, body: string) =>
      Effect.suspend(() => {
        writes.push("comment");
        return answer("comment", n, () => {
          comments.push(body);
          return { url: `https://github.com/o/r/issues/${ISSUE}#issuecomment-${comments.length}` };
        });
      }),
    setLabel: otherWrite("setLabel"),
    closeIssue: otherWrite("closeIssue"),
  } as unknown as Forge["Service"]);
  return { forge, comments, calls, writes, assignees: () => [...assignees] };
};

type Hub = ReturnType<typeof github>;
type Before = {
  /** The lane's events before the start. */
  readonly events?: ReadonlyArray<Event>;
  /** An operator that has the lane when the start comes. */
  readonly holder?: string;
  /** The store the start runs on, made from the real one: a local step of it can fail. */
  readonly broken?: Broken;
};
type Broken = (store: Store["Service"]) => Store["Service"];
/** `refusal`: the line it was refused with; null when it went on. `holder`: who holds the lane after. `lane`: its step before; `laneAfter`: after. */
type Started = { readonly refusal: string | null; readonly holder: string | null; readonly lane: string; readonly laneAfter: string };

/** One start on a fresh store. */
const startOn = (hub: Hub, id: string | null, take: Take, before: Before = {}): Promise<Started> => {
  const target: Target = { repo, issue: ISSUE, root: dir, config: defaults };
  const rules = rulesOf(defaults);
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      let kept = yield* store.read(repo, ISSUE, rules);
      for (const event of before.events ?? []) kept = yield* store.append(repo, ISSUE, kept, event, rules);
      if (before.holder !== undefined) yield* claim(target, before.holder, false);
      const got = yield* start(target, id, take).pipe(
        Effect.provideService(Forge, hub.forge),
        Effect.provideService(Store, before.broken?.(store) ?? store),
        Effect.result,
      );
      const { lease } = yield* store.lease(repo, ISSUE);
      return {
        refusal: got._tag === "Failure" ? got.failure.why : null,
        holder: lease !== null && lease.until > Date.now() ? lease.holder : null,
        lane: kept.lane._tag,
        laneAfter: (yield* store.read(repo, ISSUE, rules)).lane._tag,
      };
    }).pipe(Effect.provide(layer)) as Effect.Effect<Started, unknown>,
  );
};

/** Checks the start was refused in one line, and answers that line. */
const lineOf = ({ refusal }: Started, label: string): string => {
  expect(refusal, `refused: ${label}`).not.toBeNull();
  const line = (refusal ?? "").trim();
  expect(line, `one line: ${label}`).not.toMatch(/[\r\n]/);
  return line;
};

const labelOf = (assigned: ReadonlyArray<string>) => (assigned.length === 0 ? "nobody assigned" : `assigned: ${assigned.join(" + ")}`);

describe("a start that is refused", () => {
  it("p1: a take-over of the issue while another operator holds the lane is refused by the lock and changes nothing on GitHub", async () => {
    for (const assigned of [[BORA], [ME, BORA]]) {
      const label = labelOf(assigned);
      const hub = github(assigned);
      const started = await startOn(hub, OPERATOR, takeFrom(BORA), { holder: EARLIER });
      expect(lineOf(started, label), label).toMatch(/another operator/i);
      expect(hub.assignees(), label).toEqual(assigned);
      expect(hub.comments, label).toEqual([]);
      expect(hub.writes, label).toEqual([]);
      expect(started.holder, label).toBe(EARLIER);
    }
  });

  it("p2: a take-over that names other people than those assigned now is refused, names who is assigned and changes nothing", async () => {
    const cases: ReadonlyArray<{ readonly named: ReadonlyArray<string>; readonly assigned: ReadonlyArray<string> }> = [
      // Someone else instead.
      { named: [BORA], assigned: [CEM] },
      { named: [BORA], assigned: [ME, CEM] },
      // One more.
      { named: [BORA], assigned: [BORA, CEM] },
      { named: [BORA], assigned: [CEM, ME, BORA] },
      // One fewer.
      { named: [BORA, CEM], assigned: [BORA] },
      { named: [BORA, CEM], assigned: [CEM, ME] },
      { named: [BORA], assigned: [] },
      { named: [BORA], assigned: [ME] },
    ];
    for (const { named, assigned } of cases) {
      const label = `named ${named.join(" + ")}, ${labelOf(assigned)}`;
      const hub = github(assigned);
      const line = lineOf(await startOn(hub, OPERATOR, takeFrom(...named)), label);
      for (const login of assigned.filter((a) => a !== ME)) expect(line, label).toContain(login);
      expect(hub.writes, label).toEqual([]);
      expect(hub.assignees(), label).toEqual(assigned);
    }
  });

  it("p7: when GitHub applies the assignment but the assign call fails, the start gives GitHub's reason and only the user's assignment is gone", async () => {
    const reason = "GitHub failed (502)";
    for (const { assigned, take } of [
      { assigned: [], take: PLAIN },
      { assigned: [BORA], take: takeFrom(BORA) },
      { assigned: [BORA, CEM], take: takeFrom(BORA, CEM) },
    ]) {
      const label = labelOf(assigned);
      const hub = github(assigned, (call) => (call === "assign" ? reason : null));
      const started = await startOn(hub, OPERATOR, take);
      expect(lineOf(started, label), label).toContain(reason);
      expect(hub.calls, label).toContain("assign");
      expect(hub.assignees(), label).toEqual(assigned);
    }
  });

  it("p8: when the assign call fails and the assignment cannot be read back or removed, one line gives the reason and says the user may still be assigned", async () => {
    // GitHub's reason may hold a line break.
    const assignFails = "GitHub said 422:\nassign reply lost";
    const faults: Readonly<Record<string, Fails>> = {
      "the read back fails": (call, before) =>
        call === "assign" ? assignFails : call === "read" && before.includes("assign") ? "GitHub failed (503)" : null,
      "the removal fails": (call) => (call === "assign" ? assignFails : call === "unassign" ? "GitHub failed (504)" : null),
    };
    for (const [fault, fails] of Object.entries(faults))
      for (const { assigned, take } of [
        { assigned: [], take: PLAIN },
        { assigned: [BORA], take: takeFrom(BORA) },
      ]) {
        const label = `${fault}, ${labelOf(assigned)}`;
        const line = lineOf(await startOn(github(assigned, fails), OPERATOR, take), label);
        expect(line, label).toContain("GitHub said 422");
        expect(line, label).toContain("assign reply lost");
        expect(line, label).toContain(ME);
        expect(line, label).toMatch(/\bmay still be\b/i);
      }
  });

  it("p9: when the read right after the assignment fails, the start gives its reason, removes the user's assignment and leaves the lane free", async () => {
    const reason = "GitHub failed (503)";
    for (const { assigned, take } of [
      { assigned: [], take: PLAIN },
      { assigned: [BORA], take: takeFrom(BORA) },
    ]) {
      const label = labelOf(assigned);
      const hub = github(assigned, (call, before) => (call === "read" && before.includes("assign") ? reason : null));
      const started = await startOn(hub, OPERATOR, take);
      expect(lineOf(started, label), label).toContain(reason);
      expect(hub.calls, label).toContain("assign");
      expect(hub.assignees(), label).toEqual(assigned);
      expect(started.holder, label).toBeNull();
    }
  });

  it("p10: when the take-over's comment cannot be posted, the start gives the reason, the others stay assigned and the user does not", async () => {
    const reason = "GitHub said 403: comments are locked";
    for (const assigned of [[BORA], [BORA, CEM]]) {
      const label = labelOf(assigned);
      const hub = github(assigned, (call) => (call === "comment" ? reason : null));
      const started = await startOn(hub, OPERATOR, takeFrom(...assigned));
      expect(lineOf(started, label), label).toContain(reason);
      expect(hub.calls, label).toContain("comment");
      expect(hub.assignees(), label).toEqual(assigned);
    }
  });

  it("p11: when a call after the take-over's comment fails, one line gives the reason and says the user is still assigned, and the lane is free", async () => {
    const reason = "GitHub failed (502)";
    const faults: Readonly<Record<string, Fails>> = {
      "removing the other person fails": (call) => (call === "unassign" ? reason : null),
      "the last read fails": (call, before) => (call === "read" && before.includes("unassign") ? reason : null),
    };
    for (const [fault, fails] of Object.entries(faults))
      for (const assigned of [[BORA], [ME, BORA]]) {
        const label = `${fault}, ${labelOf(assigned)}`;
        const hub = github(assigned, fails);
        const started = await startOn(hub, OPERATOR, takeFrom(BORA));
        const line = lineOf(started, label);
        // The case is the one meant: the comment is there, and so is the user's assignment.
        expect(hub.comments, label).toHaveLength(1);
        expect(hub.assignees(), label).toContain(ME);
        expect(line, label).toContain(reason);
        expect(line, label).toContain(ME);
        expect(line, label).toMatch(/\b(still|stays?|remains?)\b.*\bassigned\b/i);
        expect(started.holder, label).toBeNull();
      }
  });

  it("p12: when the read after the assignment and the user's removal both fail, one line gives both reasons and says the removal failed", async () => {
    const hub = github([], (call, before) =>
      call === "read" && before.includes("assign") ? "GitHub failed (503)" : call === "unassign" ? "GitHub failed (504)" : null,
    );
    const line = lineOf(await startOn(hub, OPERATOR, PLAIN), "both fail");
    expect(hub.assignees()).toEqual([ME]);
    expect(line).toContain("GitHub failed (503)");
    expect(line).toContain("GitHub failed (504)");
    expect(line).toMatch(/could not (be )?remove/i);
    expect(line).toMatch(new RegExp(`your own|${ME}`, "i"));
  });
});

const LOCK_REASON = "another operator took the lane at the same moment";
const lockFails: Broken = (store) => Store.of({ ...store, hold: () => Effect.fail(new StoreError({ why: LOCK_REASON })) });

/** Checks `line` says once, before `reason`, that the user may still be assigned, and ends in `reason`. */
const expectMaybeAssigned = (line: string, reason: string, label: string) => {
  expect(line.match(/may still be assigned/gi), label).toHaveLength(1);
  expect(line, label).toContain(`@${ME} may still be assigned`);
  expect(line.endsWith(reason), `${label}: ends in the reason: ${line}`).toBe(true);
};

describe("a start whose local step fails after it claimed the issue (issue #173)", () => {
  const CLAIMS = [
    { assigned: [], take: PLAIN },
    { assigned: [BORA], take: takeFrom(BORA) },
  ];
  const KEPT_OPEN: ReadonlyArray<Event> = [{ _tag: "ClosedByOwner", why: "start over", keepIssue: true }];

  it("p1: a lock that cannot be taken gives its reason and says the user may still be assigned", async () => {
    for (const { assigned, take } of CLAIMS) {
      const label = labelOf(assigned);
      const hub = github(assigned);
      const started = await startOn(hub, OPERATOR, take, { broken: lockFails });
      expectMaybeAssigned(lineOf(started, label), LOCK_REASON, label);
      expect(hub.assignees(), label).toEqual([ME]);
      expect(started.holder, label).toBeNull();
    }
  });

  it("p1: when another operator gets the lane during the claim, the line still ends in the command to copy", async () => {
    /** The lane is free at the first look, and held at the next one. */
    const heldLater: Broken = (store) => {
      let looks = 0;
      return Store.of({
        ...store,
        lease: (r, n) =>
          Effect.suspend(() =>
            looks++ === 0 ? store.lease(r, n) : Effect.succeed({ lease: { holder: EARLIER, until: Date.now() + 60_000, fence: 1 }, rev: 1 }),
          ),
      });
    };
    const line = lineOf(await startOn(github([]), OPERATOR, PLAIN, { broken: heldLater }), "held later");
    expect(line).toMatch(/run by another operator/);
    expectMaybeAssigned(line, `cirak operator --issue ${ISSUE} --take-over`, "held later");
  });

  it("p2: a new start after --keep-issue says the same when it cannot read the history, keep the restart or take the lock", async () => {
    const fail = (why: string) => () => Effect.fail(new StoreError({ why }));
    const faults: ReadonlyArray<{ readonly reason: string; readonly broken: Broken }> = [
      { reason: "could not read the lane: Broken", broken: (store) => Store.of({ ...store, history: fail("could not read the lane: Broken") }) },
      { reason: "the lane moved or could not be kept: Broken", broken: (store) => Store.of({ ...store, append: fail("the lane moved or could not be kept: Broken") }) },
      { reason: LOCK_REASON, broken: lockFails },
    ];
    for (const { reason, broken } of faults)
      for (const { assigned, take } of CLAIMS) {
        const label = `${reason}, ${labelOf(assigned)}`;
        const hub = github(assigned);
        const started = await startOn(hub, OPERATOR, take, { events: KEPT_OPEN, broken });
        expect(started.lane, label).toBe("Closed");
        // Only the lock comes after the new lane is kept.
        const began = broken === lockFails;
        expect(started.laneAfter, label).toBe(began ? "Triage" : "Closed");
        expect(started.refusal, label).toMatch(began ? /^started a new lane on issue #146, at triage, but could not take its lock/ : /^did not start a lane/);
        expectMaybeAssigned(lineOf(started, label), reason, label);
        expect(hub.assignees(), label).toEqual([ME]);
      }
  });

  it("p2: when the closed lane's commits cannot be kept, one line gives git's reason and says once that the user may still be assigned", async () => {
    const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    const commit = (text: string) =>
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit-tree", "-m", text, git("hash-object", "-w", "-t", "tree", "/dev/null"));
    git("update-ref", `refs/cirak/lane/${ISSUE}`, commit("the lane"));
    // The ref the commits would move to already holds another commit.
    git("update-ref", `refs/cirak/closed/${ISSUE}/1`, commit("something else"));

    const hub = github([]);
    const line = lineOf(await startOn(hub, OPERATOR, PLAIN, { events: KEPT_OPEN }), "commits not kept");
    expect(line).toMatch(/could not keep the closed lane's commits: .*refs\/cirak\/closed/);
    expect(line.match(/may still be assigned/gi)).toHaveLength(1);
    expect(line).toContain(`@${ME} may still be assigned`);
    expect(hub.assignees()).toEqual([ME]);
  });
});

const sha = "a".repeat(40);
const ENDINGS: ReadonlyArray<{ readonly lane: string; readonly events: ReadonlyArray<Event> }> = [
  { lane: "Closed", events: [{ _tag: "NotActionable", reason: "nothing to build" }] },
  {
    lane: "Done",
    events: [
      { _tag: "Triaged", doneWhen: ["posts once"] },
      { _tag: "Planned", plan: "Post once" },
      { _tag: "PlanApproved" },
      { _tag: "Built", pr: 7 },
      { _tag: "ChecksPassed", sha },
      { _tag: "ReviewPassed", sha, judged: [{ id: "c1", version: 1 }] },
      { _tag: "Merged", sha },
    ],
  },
];

describe("a start on a lane that has ended", () => {
  it("p13: a start on an ended lane, by an operator or by hand, goes on while someone else is assigned and changes nothing on the issue", async () => {
    for (const { lane, events } of ENDINGS)
      for (const id of [OPERATOR, null]) {
        const label = `${lane}, ${id ?? "by hand"}`;
        const hub = github([BORA]);
        const started = await startOn(hub, id, PLAIN, { events });
        expect(started.lane, label).toBe(lane);
        expect(started.refusal, label).toBeNull();
        expect(hub.writes, label).toEqual([]);
        expect(hub.assignees(), label).toEqual([BORA]);
      }
  });
  it("p3: an operator's start on an ended lane that cannot take the lock gives only the lock's reason, and nothing about an assignment", async () => {
    for (const { lane, events } of ENDINGS) {
      const hub = github([BORA]);
      const started = await startOn(hub, OPERATOR, PLAIN, { events, broken: lockFails });
      expect(started.lane, lane).toBe(lane);
      expect(lineOf(started, lane), lane).toBe(LOCK_REASON);
      expect(hub.writes, lane).toEqual([]);
    }
  });
});
