import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaults, rulesOf } from "./config.ts";
import { Forge, ForgeError, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { Store, testLayer } from "./store.ts";
import { claim, start, type Target } from "./work.ts";

// Starting a lane claims its issue on GitHub (issue #146). The store is the real one, in memory; GitHub is a stand-in
// that keeps the issue's assignees and comments, and lists every call that would write to the issue.

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 146;
const ME = "ada-signed-in";
const BORA = "bora-other";
const CEM = "cem-third";
const OPERATOR = "new-operator";
const PLAIN: Take = { operator: false, issue: null };

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-start-"));
  vi.stubEnv("CIRAK_HOME", join(dir, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** How GitHub answers an assignment: it takes it, ignores it without a word, refuses it, or takes it as someone else's lands too. */
type OnAssign = "takes" | "ignores" | { readonly refuses: string } | { readonly alsoAssigns: string };

const github = (assigned: ReadonlyArray<string>, onAssign: OnAssign = "takes") => {
  let assignees = [...assigned];
  const comments: Array<string> = [];
  /** Every call on the assignees, in order. */
  const calls: Array<"read" | "assign" | "unassign"> = [];
  /** Every call that asks GitHub to change the issue. */
  const writes: Array<string> = [];
  /** Every login GitHub was asked to remove. */
  const removed: Array<string> = [];
  const onIssue = (n: number) => {
    if (n !== ISSUE) throw new Error(`a call on #${n}, not on #${ISSUE}`);
  };
  const add = (login: string) => {
    if (!assignees.some((a) => same(a, login))) assignees.push(login);
  };
  const write = (name: string) => (_: Repo, n: number) =>
    Effect.sync(() => {
      onIssue(n);
      writes.push(name);
    });
  const forge = Forge.of({
    login: () => Effect.succeed(ME),
    canonical: (r: Repo) => Effect.succeed(r),
    issue: () =>
      Effect.succeed({ title: "Claim an issue", body: "the body", open: true, url: `https://github.com/o/r/issues/${ISSUE}`, comments: [] }),
    assignees: (_: Repo, n: number) =>
      Effect.sync(() => {
        onIssue(n);
        calls.push("read");
        return [...assignees];
      }),
    assign: (_: Repo, n: number, login: string) =>
      Effect.suspend(() => {
        onIssue(n);
        calls.push("assign");
        writes.push(`assign ${login}`);
        if (onAssign === "ignores") return Effect.void;
        if (typeof onAssign === "object" && "refuses" in onAssign)
          return Effect.fail(new ForgeError({ operation: "assign", why: onAssign.refuses }));
        add(login);
        if (typeof onAssign === "object") add(onAssign.alsoAssigns);
        return Effect.void;
      }),
    unassign: (_: Repo, n: number, logins: ReadonlyArray<string>) =>
      Effect.sync(() => {
        onIssue(n);
        calls.push("unassign");
        writes.push(`unassign ${logins.join(", ")}`);
        removed.push(...logins);
        assignees = assignees.filter((a) => !logins.some((l) => same(a, l)));
      }),
    comment: (_: Repo, n: number, body: string) =>
      Effect.sync(() => {
        onIssue(n);
        writes.push("comment");
        comments.push(body);
        return { url: `https://github.com/o/r/issues/${ISSUE}#issuecomment-${comments.length}` };
      }),
    setLabel: write("setLabel"),
    closeIssue: write("closeIssue"),
  } as unknown as Forge["Service"]);
  return { forge, comments, calls, writes, removed, assignees: () => [...assignees] };
};

type Hub = ReturnType<typeof github>;
type Take = { readonly operator: boolean; readonly issue: ReadonlyArray<string> | null };
type Before = {
  /** The lane's events before the start. */
  readonly events?: ReadonlyArray<Event>;
  /** An operator that got the lane before and never let it go. */
  readonly dead?: string;
};
/** `refusal`: the line the start was refused with; null when it went on. `holder`: who holds the lane after it. */
type Started = { readonly refusal: string | null; readonly holder: string | null };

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
      if (before.dead !== undefined) yield* claim(target, before.dead, false);
      const got = yield* start(target, id, take).pipe(Effect.provideService(Forge, hub.forge), Effect.result);
      const { lease } = yield* store.lease(repo, ISSUE);
      return {
        refusal: got._tag === "Failure" ? got.failure.why : null,
        holder: lease !== null && lease.until > Date.now() ? lease.holder : null,
      };
    }).pipe(Effect.provide(layer)) as Effect.Effect<Started, unknown>,
  );
};

/** Checks the start was refused in one line, and answers that line. */
const lineOf = ({ refusal }: Started, label = ""): string => {
  expect(refusal, `refused ${label}`).not.toBeNull();
  const line = refusal ?? "";
  expect(line.trim(), `one line ${label}`).not.toMatch(/[\r\n]/);
  return line;
};

const triaged: ReadonlyArray<Event> = [{ _tag: "Triaged", doneWhen: ["posts once"] }];

describe("starting a lane claims its issue", () => {
  it("p1: a start on an issue nobody is assigned to assigns the signed-in user, reads it back and gives the operator the lane", async () => {
    const hub = github([]);
    const started = await startOn(hub, OPERATOR, PLAIN);
    expect(started.refusal).toBeNull();
    expect(hub.assignees()).toEqual([ME]);
    expect(hub.calls).toContain("assign");
    expect(hub.calls.lastIndexOf("read")).toBeGreaterThan(hub.calls.lastIndexOf("assign"));
    expect(started.holder).toBe(OPERATOR);
  });

  it("p2: a start on an issue assigned only to the signed-in user goes on and writes nothing to the issue", async () => {
    // GitHub logins are the same in any case.
    for (const mine of [ME, ME.toUpperCase()]) {
      const hub = github([mine]);
      const started = await startOn(hub, OPERATOR, PLAIN);
      expect(started.refusal, mine).toBeNull();
      expect(started.holder, mine).toBe(OPERATOR);
      expect(hub.writes, mine).toEqual([]);
      expect(hub.assignees(), mine).toEqual([mine]);
    }
  });

  it("p3: a start while another person is assigned, alone or beside the user, is refused by name and changes nothing", async () => {
    for (const assigned of [[BORA], [ME, BORA], [BORA, ME]]) {
      const label = assigned.join(" + ");
      const hub = github(assigned);
      const started = await startOn(hub, OPERATOR, PLAIN);
      expect(lineOf(started, label), label).toContain(BORA);
      expect(hub.writes, label).toEqual([]);
      expect(hub.assignees(), label).toEqual(assigned);
      expect(started.holder, label).toBeNull();
    }
  });

  it("p4: a start by hand of a lane with no steps, while another person is assigned, is refused by name and changes nothing", async () => {
    for (const assigned of [[BORA], [ME, BORA]]) {
      const label = assigned.join(" + ");
      const hub = github(assigned);
      const started = await startOn(hub, null, PLAIN);
      expect(lineOf(started, label), label).toContain(BORA);
      expect(hub.writes, label).toEqual([]);
      expect(hub.assignees(), label).toEqual(assigned);
    }
  });

  it("p5: when another person is assigned before the read-back, the start is refused by name and only the user's assignment is removed", async () => {
    const hub = github([], { alsoAssigns: BORA });
    const started = await startOn(hub, OPERATOR, PLAIN);
    expect(lineOf(started)).toContain(BORA);
    expect(hub.assignees()).toEqual([BORA]);
    // The other person was never taken off, not even for a moment.
    expect(hub.removed.filter((login) => !same(login, ME))).toEqual([]);
  });

  it("p6: when GitHub answers the assignment with an error, the start is refused with its reason and no operator holds the lane", async () => {
    const reason = "GitHub said 403: Must have push access to the repository";
    const hub = github([], { refuses: reason });
    const started = await startOn(hub, OPERATOR, PLAIN);
    expect(lineOf(started)).toContain(reason);
    expect(started.holder).toBeNull();
  });

  it("p7: when GitHub takes the call but the read-back shows nobody, the start is refused and says GitHub did not accept it", async () => {
    const hub = github([], "ignores");
    const started = await startOn(hub, OPERATOR, PLAIN);
    expect(hub.calls).toContain("assign");
    expect(lineOf(started)).toMatch(/GitHub\b.*\baccept/i);
  });

  // The names are in another order and letter case than GitHub's: they are the same people.
  it("p8: a start that takes the issue over leaves the user as the only assignee, and one comment that names all of them", async () => {
    for (const assigned of [[BORA, CEM], [BORA, ME, CEM]]) {
      const label = assigned.join(" + ");
      const hub = github(assigned);
      const started = await startOn(hub, OPERATOR, { operator: false, issue: [CEM.toUpperCase(), BORA] });
      expect(started.refusal, label).toBeNull();
      expect(hub.assignees(), label).toEqual([ME]);
      expect(hub.comments, label).toHaveLength(1);
      for (const login of [ME, BORA, CEM]) expect(hub.comments[0], label).toContain(login);
    }
  });

  it("p9: a start with only the dead-operator take-over, while another person is assigned, is refused by name and changes nothing", async () => {
    for (const events of [[], triaged]) {
      const label = `${events.length} steps`;
      const hub = github([BORA]);
      const started = await startOn(hub, OPERATOR, { operator: true, issue: null }, { events, dead: "dead-operator" });
      expect(lineOf(started, label), label).toContain(BORA);
      expect(hub.writes, label).toEqual([]);
      expect(hub.assignees(), label).toEqual([BORA]);
    }
  });
});
