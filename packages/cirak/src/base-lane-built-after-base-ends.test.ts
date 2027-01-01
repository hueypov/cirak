import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { BASE_PR, LOW, sh, world } from "./base-lane-start.test.ts";
import { type Config, defaults } from "./config.ts";
import { laneRef } from "./local.ts";
import { built, type Target } from "./work.ts";

// The base of a lane ends while its first builder works (issue #139): after the copy is made, and before `cirak built`.

/** Issue 142's lane in `w`, with the same settings as that world's own. */
const targetIn = (w: ReturnType<typeof world>): Target => {
  const config: Config = {
    ...defaults,
    prefix: "",
    github: "none",
    install: [],
    rounds: 3,
    checks: [{ name: "sound", run: ["sh", "-c", "! test -f broken.ts"] }],
    ship: { ...defaults.ship, ask: true },
    mutation: { ...defaults.mutation, on: false },
  };
  return { repo: { owner: "acme", name: "web" }, issue: 142, root: w.root, config };
};

describe("a base that ends while the first builder works", { timeout: 120_000 }, () => {
  it("a first build finished after its base was merged and deleted is recorded, and its commits are kept", async () => {
    const w = world();
    const { head, saved, events, lane } = await w.run(Effect.gen(function* () {
      yield* w.begin(LOW);
      yield* w.planned();
      const at = yield* w.copy();
      writeFileSync(join(at, "own.ts"), "own work\n");
      sh(at, "add", "-A");
      sh(at, "commit", "-q", "-m", "Add own work");
      const head = sh(at, "rev-parse", "HEAD");
      w.land(BASE_PR, "squash", true);
      yield* built(targetIn(w), at, { summary: "Done", deviations: [], notes: [] });
      const kept = yield* w.read();
      const saved = sh(w.root, "rev-parse", laneRef(142));
      // The lane runs on from the recorded build.
      yield* w.next();
      return { head, saved, events: kept.events, lane: kept.lane };
    }));
    expect(events.filter((e) => e._tag === "Built")).toHaveLength(1);
    expect(lane._tag).not.toBe("Build");
    expect(sh(w.root, "merge-base", head, saved)).toBe(head);
    // The finished commit is in the PR, which goes into the default branch now.
    expect(w.work()?.base).toBe("main");
    expect(sh(w.origin, "merge-base", head, w.tip("cirak-142"))).toBe(head);
  });
});
