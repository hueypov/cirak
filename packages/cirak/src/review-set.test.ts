import { readdirSync } from "node:fs";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { type Config, defaults } from "./config.ts";
import { Lean, type LeanAsk, type LeanDone, LeanError } from "./lean.ts";
import { loadBrief } from "./prompts.ts";
import { type CaseResult, readSet, reportOf, type ReviewCase, runSet, type SetAnswer } from "./review-set.ts";

const account = { provider: "claude", t3: null, configDir: "/logins/second" } as const;
const config: Pick<Config, "agents" | "accounts"> = {
  agents: { ...defaults.agents, review: { model: "second:some-model", backup: "claude:other-model", effort: "medium", budget: 0.7 } },
  accounts: { second: account },
};
const usage = { input: 1, cacheWrite: 0, cacheRead: 0, output: 1 };
const done = (form: unknown, usd: number | null = 0.1): LeanDone => ({ session: "s", form, usage, usd });
const failed = (usd: number | null) => new LeanError({ kind: "failed", why: "usage limit reached", usd, usage: null });

/** Runs the cases on a fake model, and keeps what each run was sent and what lay in its folder. */
const runOn = async (cases: ReadonlyArray<ReviewCase>, answer: (ask: LeanAsk) => LeanDone | LeanError) => {
  const asks: Array<LeanAsk & { readonly inFolder: ReadonlyArray<string> }> = [];
  const run = (ask: LeanAsk) =>
    Effect.suspend(() => {
      asks.push({ ...ask, inFolder: readdirSync(ask.cwd) });
      const said = answer(ask);
      return said instanceof LeanError ? Effect.fail(said) : Effect.succeed(said);
    });
  const results = await Effect.runPromise(runSet(cases, config).pipe(Effect.provideService(Lean, Lean.of({ run }))));
  return { asks, results };
};

const caseOf = (id: string, answer: SetAnswer, confirmed: string | null = null): ReviewCase => ({
  id,
  issue: 74,
  finding: `finding of ${id}`,
  lines: ["the lane waits"],
  file: "src/a.ts",
  code: `code of ${id}`,
  answer,
  reason: `because ${id}`,
  confirmed,
});
const resultOf = (id: string, answer: SetAnswer, given: SetAnswer | null, usd: number | null = 0.1): CaseResult => ({
  case: caseOf(id, answer),
  given,
  why: given === null ? "usage limit reached" : null,
  usd,
});
const linesOf = (results: ReadonlyArray<CaseResult>) => reportOf(results, config).split("\n");

describe("the review set", () => {
  it("p1: asks the review step's model once about each case in the repo, with the brief as it is now and no answer shown", async () => {
    const cases = readSet();
    const { asks } = await runOn(cases, () => done({ blocking: false, breaks: null }));
    expect(asks).toHaveLength(cases.length);
    // The part of the brief that says what blocks, as the file has it now.
    const { body } = loadBrief("review");
    const rule = body.slice(body.indexOf("A point is a finding that blocks only when"), body.indexOf("{focus}"));
    expect(rule).toContain("Accepted work is lost");
    for (const c of cases) {
      const own = asks.filter((a) => a.prompt.includes(c.finding));
      expect(own, c.id).toHaveLength(1);
      const { prompt, ...ask } = own[0]!;
      expect(ask).toMatchObject({ model: "second:some-model", account, effort: "medium", budget: 0.7, tools: [], resume: null, inFolder: [] });
      expect(prompt).toContain(rule);
      for (const shown of [c.code, c.file, ...c.lines]) expect(prompt).toContain(shown);
      for (const hidden of [c.id, c.reason]) expect(prompt).not.toContain(hidden);
    }
    expect(new Set(asks.map((a) => a.cwd)).size).toBe(cases.length);
  });

  it("holds cases with ids of their own, every answer among them, and no finding that says it blocks", () => {
    const cases = readSet();
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    expect(new Set(cases.map((c) => c.answer))).toEqual(new Set(["line", "run", "work", "advice"]));
    for (const c of cases) expect(c.finding).not.toMatch(/^c\d+\b|\bnot met\b|\badvice\b|\bblocking\b/i);
  });

  it("reads an answer as the lane does: blocking with a kind is that kind, anything else is advice", async () => {
    const forms = [
      { blocking: true, breaks: "work" },
      { blocking: true, breaks: null },
      { blocking: false, breaks: "run" },
    ];
    const cases = forms.map((_, i) => caseOf(`case-${i}`, "work"));
    const { results } = await runOn(cases, (ask) => done(forms[cases.findIndex((c) => ask.prompt.includes(c.finding))]));
    expect(results.map((r) => r.given)).toEqual(["work", "advice", "advice"]);
  });

  it("p2: says how many were right out of all, and names each wrong case with both answers", () => {
    const lines = linesOf([
      resultOf("one", "run", "run"),
      resultOf("two", "work", "advice"),
      resultOf("three", "advice", "line"),
      resultOf("four", "run", "line"),
      resultOf("five", "advice", "advice"),
    ]);
    expect(lines[0]).toBe("Reviewer: second:some-model, effort medium");
    expect(lines).toContain("2 of 5 right");
    expect(lines).toContain("  two: expected work, got advice. because two");
    expect(lines).toContain("  three: expected advice, got line. because three");
    expect(lines[lines.indexOf("Real problem, wrong kind: 1") + 1]).toBe("  four: expected run, got line. because four");
    expect(lines.join("\n")).not.toMatch(/one:|five:/);
  });

  it("p3: counts a real problem marked as advice apart from advice marked as a real problem, the worse one first", () => {
    const lines = linesOf([resultOf("a", "advice", "run"), resultOf("b", "advice", "line"), resultOf("c", "line", "advice")]);
    const worse = lines.indexOf("Real problem marked as advice (the worse mistake): 1");
    const other = lines.indexOf("Advice marked as a real problem: 2");
    expect(worse).toBeGreaterThan(-1);
    expect(other).toBeGreaterThan(worse);
    expect(lines).toContain("Real problem, wrong kind: 0");
  });

  it("p4: adds up every reported cost, a failed run's too, and says how many runs reported none", async () => {
    const cases = [caseOf("paid", "run"), caseOf("failed", "run"), caseOf("silent", "run")];
    const { results } = await runOn(cases, ({ prompt }) =>
      prompt.includes("finding of failed") ? failed(0.25) : done({ blocking: true, breaks: "run" }, prompt.includes("finding of paid") ? 0.5 : null),
    );
    expect(linesOf(results)).toContain("Cost: $0.75, without 1 of 3 runs that reported none");
    expect(linesOf([resultOf("x", "run", "run", null)])).toContain("Cost: not known (1 of 1 runs reported none)");
  });

  it("p5: goes on after a failed run, and reports that case as not answered, neither right nor wrong", async () => {
    const cases = ["first", "second", "third"].map((id) => caseOf(id, "run"));
    const { asks, results } = await runOn(cases, ({ prompt }) =>
      prompt.includes("finding of first") ? failed(null) : prompt.includes("finding of second") ? done({ blocking: "yes" }) : done({ blocking: true, breaks: "run" }),
    );
    expect(asks).toHaveLength(3);
    expect(results.map((r) => r.given)).toEqual([null, null, "run"]);
    const lines = linesOf(results);
    expect(lines).toContain("1 of 3 right");
    for (const group of ["Real problem marked as advice (the worse mistake)", "Advice marked as a real problem", "Real problem, wrong kind"])
      expect(lines).toContain(`${group}: 0`);
    expect(lines[lines.indexOf("Not answered: 2") + 1]).toBe("  first: expected run, got no answer. usage limit reached");
  });

  it("says how many answers the owner has not confirmed", () => {
    const results = [resultOf("a", "run", "run"), { ...resultOf("b", "run", "run"), case: caseOf("b", "run", "2027-01-31") }];
    expect(linesOf(results)).toContain("Answers the owner has not confirmed: 1");
  });
});
