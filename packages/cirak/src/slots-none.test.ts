import { describe, expect, it } from "vitest";
import { examPrompt } from "./exam.ts";
import { mutantsPrompt } from "./mutation.ts";
import type { Survived } from "./mutant.ts";
import { criteriaOf } from "./criteria.ts";
import { type ReviewPack, reviewPrompt } from "./review.ts";
import { findingProperties, saidOf, writerPrompt } from "./testwriter.ts";

const survived = [{ mutant: "src/a.ts:1:2:abcdef", mutator: "StringLiteral", original: '"x"', replacement: '""' }] as unknown as ReadonlyArray<Survived>;

const writerAsk = {
  issue: "#7 T",
  plan: "p",
  base: "abc",
  on: "default" as const,
  properties: findingProperties(["x"]),
  decisions: [],
  api: null,
  box: { includes: ["**/*.test.ts"], taken: [] },
  testCommand: ["pnpm", "vitest", "run"],
  redo: null,
};

const pack: ReviewPack = {
  issue: { number: 3, title: "T", body: "Some body" },
  change: "PR #12",
  head: "abc",
  criteria: criteriaOf(["x"]),
  plan: "p",
  deviations: [],
  decisions: [],
  checks: ["lint"],
  files: [{ path: "a.ts", added: 1, removed: 2, kind: "code" }],
  diff: "diff --git a/a.ts b/a.ts",
  rules: [],
  rubrics: [{ kind: "code", text: "- **x**: y", ids: ["x"], own: null }],
  noise: [],
};

describe("slots that say None. or join parts", () => {
  it("mutantsPrompt says None. when no file is taken", () => {
    const text = mutantsPrompt({ issue: "#7", head: "abc", survived, includes: ["**/*.test.ts"], taken: [], note: null });
    expect(text).toContain("These exist already, so they are never written:\n\nNone.");
  });

  it("writerPrompt says None. under Where to look", () => {
    expect(writerPrompt(writerAsk)).toContain("# Where to look\n\nNone.");
  });

  it("writerPrompt says None. under Files to write again on a first try", () => {
    expect(writerPrompt(writerAsk)).toContain("# Files to write again\n\nNone.");
  });

  it("saidOf puts each gap on its own line", () => {
    expect(saidOf({ gaps: ["first gap", "second gap"] })).toBe("\n\nGaps:\n- first gap\n- second gap");
  });

  it("examPrompt puts a blank line between the redo's files", () => {
    const text = examPrompt({
      issue: "#3",
      changes: [
        { path: "a.yml", change: "c1", why: "w1" },
        { path: "b.yml", change: "c2", why: "w2" },
      ],
      redo: { note: "Again", files: [{ path: "a.yml", text: "x: 1" }, { path: "b.yml", text: "y: 2" }] },
    });
    expect(text).toContain("`a.yml`\n```\nx: 1\n```\n\n`b.yml`\n```\ny: 2\n```");
  });

  it("reviewPrompt says the checks below ran at this head", () => {
    expect(reviewPrompt(pack)).toContain("# Properties, as the tools found them\n\nThe checks below ran at this head.\n\nThese are results from code");
  });

  it("reviewPrompt says None. under Noise from this lane when there is none", () => {
    expect(reviewPrompt(pack)).toContain("# Noise from this lane\n\nNone.\n\nDo not raise these again.");
  });
});
