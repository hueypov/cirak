import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { BASE_PR, LOW, world } from "./base-lane-start.test.ts";
import { type Config, defaults } from "./config.ts";
import { Forge } from "./forge.ts";
import * as Work from "./work.ts";

// The last look at a lane's base, right before its merge (issue #212). base-lane-merge-gaps.test.ts ends the base during
// the wait for the checks, which the look after that wait already sees.

/** A lane on LOW goes to its end. `late` happens once, at the merge step's last read of the PR, after that first look. */
const shipWith = (w: ReturnType<typeof world>, late: () => void) => {
  const config: Config = {
    ...defaults,
    prefix: "",
    github: "every",
    install: [],
    checks: [{ name: "sound", run: ["true"] }],
    ship: { ...defaults.ship, ask: false },
    mutation: { ...defaults.mutation, on: false },
  };
  let at: "before" | "waited" | "done" = "before";
  return w.run(
    Effect.gen(function* () {
      yield* w.build(LOW);
      const forge = yield* Forge;
      const githubChecks = () =>
        Effect.sync(() => {
          if (at === "before") at = "waited";
          return { complete: true, contexts: [{ name: "suite", kind: "check" as const, required: true, state: "green" as const }] };
        });
      const pr: typeof forge.pr = (repo, n) =>
        Effect.suspend(() => {
          if (at === "waited") {
            at = "done";
            late();
          }
          return forge.pr(repo, n);
        });
      yield* Work.next({ repo: { owner: "acme", name: "web" }, issue: 142, root: w.root, config }).pipe(
        Effect.provideService(Forge, { ...forge, githubChecks, pr } as unknown as Forge["Service"]),
      );
      expect(at).toBe("done");
      return yield* w.read();
    }),
  );
};

const merges = (w: ReturnType<typeof world>) => w.log.filter((l) => l.what === "merge").map((m) => m.into);

describe("a base that ends after the wait, right before the merge", { timeout: 120_000 }, () => {
  it("merges into the default branch only, once the base merged and stayed", async () => {
    const w = world(false);
    const { lane } = await shipWith(w, () => void w.land(BASE_PR));
    expect(merges(w)).toEqual(["main"]);
    expect(lane._tag).toBe("Done");
  });

  it("goes on when GitHub itself pointed the PR at the default branch, as it does when the base is deleted", async () => {
    const w = world(false);
    const { lane, events } = await shipWith(w, () => {
      w.land(BASE_PR, "merge", true);
      const [n, own] = [...w.prs].find(([, p]) => p.branch === "cirak-142")!;
      w.prs.set(n, { ...own, base: "main" });
    });
    expect(events.filter((e) => e._tag === "Stuck")).toEqual([]);
    expect(merges(w)).toEqual(["main"]);
    expect(lane._tag).toBe("Done");
  });
});
