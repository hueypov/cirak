import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaults, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import { Store, testLayer } from "./store.ts";
import { say } from "./work.ts";

// What the owner's close does to the issue's assignees (issue #146). The store is the real one, in memory; GitHub is a
// stand-in that keeps the assignees.

const repo: Repo = { owner: "o", name: "r" };
const ISSUE = 146;
const ME = "ada-signed-in";
const BORA = "bora-other";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cirak-close-"));
  vi.stubEnv("CIRAK_HOME", join(dir, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** Closes a lane under way, and answers where the lane is and who is assigned after it. */
const closeWith = (keepIssue: boolean, assigned: ReadonlyArray<string>) => {
  let assignees = [...assigned];
  const forge = Forge.of({
    login: () => Effect.succeed(ME),
    issue: () =>
      Effect.succeed({ title: "Claim an issue", body: "the body", open: true, url: `https://github.com/o/r/issues/${ISSUE}`, comments: [] }),
    comment: () => Effect.succeed({ url: `https://github.com/o/r/issues/${ISSUE}#issuecomment-1` }),
    setLabel: () => Effect.void,
    closeIssue: () => Effect.void,
    assignees: () => Effect.sync(() => [...assignees]),
    assign: (_: Repo, __: number, login: string) =>
      Effect.sync(() => {
        if (!assignees.includes(login)) assignees.push(login);
      }),
    unassign: (_: Repo, n: number, logins: ReadonlyArray<string>) =>
      Effect.sync(() => {
        if (n === ISSUE) assignees = assignees.filter((a) => !logins.includes(a));
      }),
  } as unknown as Forge["Service"]);
  const rules = rulesOf(defaults);
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      const kept = yield* store.read(repo, ISSUE, rules);
      yield* store.append(repo, ISSUE, kept, { _tag: "Triaged", doneWhen: ["posts once"] }, rules);
      yield* say({ repo, issue: ISSUE, root: dir, config: defaults }, { close: "not now", keepIssue }).pipe(Effect.provideService(Forge, forge));
      return { lane: (yield* store.read(repo, ISSUE, rules)).lane._tag as string, assignees: [...assignees] };
    }).pipe(Effect.provide(layer)) as Effect.Effect<{ readonly lane: string; readonly assignees: ReadonlyArray<string> }, unknown>,
  );
};

it("p10: a close that keeps the issue open removes the user's assignment and leaves the other person's", async () => {
  const after = await closeWith(true, [ME, BORA]);
  expect(after.lane).toBe("Closed");
  expect(after.assignees).toEqual([BORA]);
});

it("p11: a close that does not keep the issue open leaves its assignees as they were", async () => {
  for (const assigned of [[ME], [ME, BORA]]) {
    const after = await closeWith(false, assigned);
    expect(after.lane).toBe("Closed");
    expect(after.assignees).toEqual(assigned);
  }
});
