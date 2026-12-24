import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer } from "effect";
import { describe, expect, it, vi } from "vitest";
import { type Config, defaults, rulesOf } from "./config.ts";
import { Forge } from "./forge.ts";
import { Lean } from "./lean.ts";
import { Store, testLayer } from "./store.ts";
import { next, type Target } from "./work.ts";

vi.mock("./local.ts", async (importOriginal) => ({ ...(await importOriginal<typeof import("./local.ts")>()), sweep: () => 0 }));

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
/** A skill's text with its line breaks folded, so a phrase split over two lines is still found. */
const skill = (name: string) => readFileSync(at(`../../../skills/${name}/SKILL.md`), "utf8").replace(/\s+/g, " ");
const help = (command: string) => execFileSync(process.execPath, [at("./bin.ts"), command, "--help"], { encoding: "utf8" });

const RULE = "## Write for GitHub";

describe("owner decisions are restated, never quoted", () => {
  it("c1: the cirak skill holds the rule once, before the issue is filed", () => {
    const text = skill("cirak");
    expect(text.split(RULE)).toHaveLength(2);
    expect(text.indexOf(RULE)).toBeLessThan(text.indexOf("## File it"));
    expect(text).toContain("neutral, professional, technical language");
    expect(text).toContain("Never repeat or closely copy the owner's chat sentences");
    expect(text).toContain("Keep every detail");
  });

  it("c2: every free-text placeholder in the cirak skill's commands asks for a restatement", () => {
    const asked = [...skill("cirak").matchAll(/--(?:text|note|why) "(<[^>]*>)"/g)].map((m) => m[1]);
    expect(asked.length).toBeGreaterThan(0);
    for (const placeholder of asked) expect(placeholder).toMatch(/^<the (decision|reason), restated>$/);
  });

  it("c3: full-automation points to the rule, and its private window file may keep the exact words", () => {
    const text = skill("full-automation");
    expect(text).toContain('Its "Write for GitHub" rule holds');
    expect(text).toContain("may keep the owner's exact words");
  });

  it("c4: the help of answer --text and cut --note asks for neutral wording", () => {
    for (const command of ["answer", "cut"]) {
      const text = help(command);
      expect(text).toContain("restated in neutral wording");
      expect(text).not.toMatch(/(their|owner's) words/);
    }
  });

  it("c4: the hint printed with triage's question asks for the answer restated", async () => {
    const config: Config = defaults;
    const target: Target = { repo: { owner: "acme", name: "web" }, issue: 130, root: "/nowhere", config };
    const turn = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* Store;
        const kept = yield* store.read(target.repo, target.issue, rulesOf(config));
        yield* store.append(target.repo, target.issue, kept, { _tag: "Asked", question: "Who are the users?" }, rulesOf(config));
        return yield* next(target);
      }).pipe(
        Effect.provide(testLayer.pipe(Layer.provide(MemoryLedger.layer()))),
        Effect.provideService(Forge, {} as Forge["Service"]),
        Effect.provideService(Lean, {} as Lean["Service"]),
      ),
    );
    expect(turn).toMatchObject({ step: "AwaitAnswer", say: ["answer --text <the answer, restated>"] });
  });
});
