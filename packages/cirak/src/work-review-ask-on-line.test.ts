import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { fromMarkdown } from "mdast-util-from-markdown";
import { describe, expect, it } from "vitest";
import { type Config, rulesOf } from "./config.ts";
import { Forge, type Repo } from "./forge.ts";
import type { Event, Lane } from "./lane.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { move, type Target } from "./work.ts";

// What the owner reads after a review on a PR: one issue line that holds the only link and the ask, and a PR comment
// whose approval words always show (issue #60).

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);

const configOf = (rounds: number) =>
  ({ rounds, ship: { ask: false }, tests: { run: null }, mutation: { on: false }, checks: [] }) as unknown as Config;

type Posted = { readonly n: number; readonly body: string; readonly url: string };

/** A fake GitHub that keeps every comment and answers a URL of its own for each. */
const fakeForge = (posted: Array<Posted>) => {
  const no = () => Effect.die("not used in this test");
  return Forge.of({
    canonical: no,
    defaultBranch: no,
    openPr: no,
    prFor: no,
    issue: no,
    issues: no,
    comment: (_repo: Repo, n: number, body: string) =>
      Effect.sync(() => {
        const url = `https://github.com/acme/web/pull/${n}#issuecomment-${1001 + posted.length}`;
        posted.push({ n, body, url });
        return { url };
      }),
    closeIssue: no,
    setLabel: () => Effect.void,
    pr: no,
    login: no,
    reviews: no,
    checkRuns: no,
    merge: no,
  } as unknown as Forge["Service"]);
};

/** Keeps `before` with no comments, then moves the lane by `event`. Answers the lane and the comments that move left. */
const moved = async (before: ReadonlyArray<Event>, event: Event, rounds = 3): Promise<{ readonly lane: Lane; readonly posted: ReadonlyArray<Posted> }> => {
  const config = configOf(rounds);
  const target: Target = { repo, issue: ISSUE, root: "/nowhere", config };
  const rules = rulesOf(config);
  const posted: Array<Posted> = [];
  const effect = Effect.gen(function* () {
    const store = yield* Store;
    let kept: Kept = yield* store.read(repo, ISSUE, rules);
    for (const e of before) kept = yield* store.append(repo, ISSUE, kept, e, rules);
    return (yield* move(target, kept, event)).lane;
  });
  const layer = Layer.mergeAll(testLayer.pipe(Layer.provide(MemoryLedger.layer())), Logger.layer([Logger.make(() => {})]));
  const lane = await Effect.runPromise(
    effect.pipe(Effect.provideService(Forge, fakeForge(posted)), Effect.provide(layer)) as Effect.Effect<Lane, unknown, never>,
  );
  return { lane, posted };
};

/** The one comment on `n`. */
const onlyOn = (posted: ReadonlyArray<Posted>, n: number): Posted => {
  const there = posted.filter((p) => p.n === n);
  expect(there, `comments on #${n}`).toHaveLength(1);
  return there[0]!;
};

const linkTargets = (body: string): ReadonlyArray<string> => [...body.matchAll(/\]\(([^)]*)\)/g)].map((m) => m[1]!);

/** The body links to `url` once, and to nothing else; the URL is not printed bare either. */
const expectOneLink = (body: string, url: string) => {
  expect(linkTargets(body)).toEqual([url]);
  expect(body.split(url)).toHaveLength(2);
};

const workOnPr: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["the parser keeps every line", "the label follows the step"] },
  { _tag: "Planned", plan: "the plan" },
  { _tag: "PlanApproved" },
  { _tag: "Built", pr: 12 },
  { _tag: "ChecksPassed", sha: SHA },
];
const examOnPr: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["it works"] },
  { _tag: "Planned", plan: "the plan", exam: [{ path: "AGENTS.md", change: "add a rule", why: "the owner asked" }] },
  { _tag: "PlanApproved" },
  { _tag: "ExamLanded", pr: 20, sha: SHA, files: ["AGENTS.md"] },
];

describe("the issue line of a review that needs the owner", () => {
  const dispute = "the owner chose a queue, but one call in order is enough";

  it("p1: a passed review that questions a decision leaves one line with one link and the ask", async () => {
    const { lane, posted } = await moved(workOnPr, { _tag: "ReviewPassed", sha: SHA, disputes: [dispute] });
    expect(lane._tag).toBe("AwaitDecision");
    const { url } = onlyOn(posted, 12);
    const { body } = onlyOn(posted, ISSUE);
    expect(body).not.toContain("\n");
    expectOneLink(body, url);
    expect(body).toMatch(/needs you/i);
    expect(body).toMatch(/decision/i);
  });

  it("p2: with two pieces of advice, the decision ask is on the link's line, above the numbered advice", async () => {
    const advice = ["name the flag", "split the parser"];
    const { lane, posted } = await moved(workOnPr, { _tag: "ReviewPassed", sha: SHA, advice, disputes: [dispute] });
    expect(lane._tag).toBe("AwaitDecision");
    const { url } = onlyOn(posted, 12);
    const { body } = onlyOn(posted, ISSUE);
    expectOneLink(body, url);
    const lines = body.split("\n");
    const linked = lines.findIndex((line) => line.includes(url));
    expect(lines[linked]).toMatch(/needs you/i);
    expect(lines[linked]).toMatch(/decision/i);
    for (const [i, text] of advice.entries()) expect(lines.indexOf(`${i + 1}. ${text}`), text).toBeGreaterThan(linked);
  });

  it("p3: a failed rule-change review that spends the writer's last try leaves one line with one link and the resume ask", async () => {
    const findings = ["the rule contradicts AGENTS.md line 4", "the new rule has no example"] as const;
    const { lane, posted } = await moved(
      [
        ...examOnPr,
        { _tag: "ExamRedo", note: "make the rule shorter" },
        { _tag: "ExamLanded", pr: 20, sha: SHA2, files: ["AGENTS.md"] },
        { _tag: "ExamRedo", note: "keep the old rule too" },
        { _tag: "ExamLanded", pr: 20, sha: SHA, files: ["AGENTS.md"] },
      ],
      {
        _tag: "ExamRedo",
        note: `a review of the rule changes found:\n${findings.map((f) => `- ${f}`).join("\n")}`,
        findings,
      } as unknown as Event,
    );
    expect(lane._tag).toBe("Parked");
    const { url } = onlyOn(posted, 20);
    const { body } = onlyOn(posted, ISSUE);
    expect(body).not.toContain("\n");
    expectOneLink(body, url);
    expect(body).toMatch(/\bresume\b/i);
  });

  it("p4: a failed review after the last fix round leaves one line with one link, the ask and the names of the choices", async () => {
    const failed = (sha: string): Event => ({
      _tag: "ReviewFailed",
      sha,
      findings: ["the parser drops the last line", "the label is never set", "no test covers the empty case"],
      breaks: [false, true, true],
    });
    const cases: ReadonlyArray<{ readonly name: string; readonly rounds: number; readonly before: ReadonlyArray<Event>; readonly sha: string }> = [
      { name: "no fix round allowed", rounds: 0, before: workOnPr, sha: SHA },
      { name: "one fix round, spent", rounds: 1, before: [...workOnPr, failed(SHA), { _tag: "Fixed" }, { _tag: "ChecksPassed", sha: SHA2 }], sha: SHA2 },
    ];
    for (const { name, rounds, before, sha } of cases) {
      const { lane, posted } = await moved(before, failed(sha), rounds);
      expect(lane._tag, name).toBe("Parked");
      const { url } = onlyOn(posted, 12);
      const { body } = onlyOn(posted, ISSUE);
      expect(body, name).not.toContain("\n");
      expectOneLink(body, url);
      expect(body, name).toMatch(/needs you/i);
      for (const choice of [/\bmerge as it is\b/i, /\bcut the scope\b/i, /\bclose\b/i]) expect(body, name).toMatch(choice);
    }
  });
});

describe("the PR comment of a passed review", () => {
  it("p5: each criterion is shown at the version the review stored", async () => {
    const [triaged, , ...rest] = workOnPr;
    const { posted } = await moved(
      [
        triaged!,
        {
          _tag: "Planned",
          plan: "the plan",
          criteria: [
            { id: "c1", version: 2, text: "the parser keeps every line, also the last", by: "owner" },
            { id: "c2", version: 1, text: "the label follows the step" },
          ],
        },
        ...rest,
      ],
      {
        _tag: "ReviewPassed",
        sha: SHA,
        judged: [
          { id: "c1", version: 2 },
          { id: "c2", version: 1 },
        ],
      },
    );
    const shown = [...onlyOn(posted, 12).body.matchAll(/\b(c\d+)\W+v(\d+)\b/g)].map((m) => `${m[1]} v${m[2]}`);
    expect([...new Set(shown)].sort()).toEqual(["c1 v2", "c2 v1"]);
  });
});

/** The parts of a Markdown node these tests read. */
type Node = {
  readonly type: string;
  readonly value?: string;
  readonly ordered?: boolean | null;
  readonly start?: number | null;
  readonly children?: ReadonlyArray<Node>;
};
const blocksOf = (markdown: string) => fromMarkdown(markdown).children as unknown as ReadonlyArray<Node>;
const textOf = (node: Node): string => node.value ?? (node.children ?? []).map(textOf).join("");

/** The PR comment a passed rule-change review with `advice` leaves on PR #20. */
const examComment = async (advice: ReadonlyArray<string>): Promise<string> => {
  const { lane, posted } = await moved(examOnPr, { _tag: "ExamReviewed", sha: SHA, advice });
  expect(lane._tag).toBe("AwaitExamOk");
  return onlyOn(posted, 20).body;
};

/** The type of each top-level block that holds the words asking for the ok: `**` still shows when they are in code. */
const approvalBlocks = (markdown: string) =>
  blocksOf(markdown)
    .filter((node) => /\bsay\W+ok\b/i.test(textOf(node)))
    .map((node) => node.type);

const nine = Array.from({ length: 9 }, (_, i) => `plain advice number ${i + 1}`);
const second = "the rule could name the file";

describe("code fences in the advice of a passed rule-change review", () => {
  it("p8: a fence that opens on a later line and never closes does not hide the approval words", async () => {
    for (const fence of ["```", "```ts", "````", "~~~"]) {
      const open = `show an example such as\n${fence}\nconst a = 1;`;
      const cases: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
        ["the only item", [open]],
        ["the first of two", [open, second]],
        ["the last of two", [second, open]],
        ["the tenth", [...nine, open]],
      ];
      for (const [where, advice] of cases) expect(approvalBlocks(await examComment(advice)), `${fence} in ${where}`).toEqual(["paragraph"]);
    }
  });

  it("p9: a fence the first advice never closes leaves the second advice its own numbered item", async () => {
    for (const fence of ["```", "~~~"]) {
      const markdown = await examComment([`show an example such as\n${fence}\nconst a = 1;`, second]);
      const items = blocksOf(markdown)
        .filter((node) => node.type === "list" && node.ordered === true)
        .flatMap((list) => (list.children ?? []).map((item, i) => ({ number: (list.start ?? 1) + i, item })));
      const holding = items.filter(({ item }) => (item.children ?? []).some((node) => node.type === "paragraph" && textOf(node) === second));
      expect(
        holding.map(({ number }) => number),
        fence,
      ).toEqual([2]);
    }
  });

  it("p10: a closed fence, or one that opens on the item's first line, does not hide the approval words", async () => {
    for (const fence of ["```", "~~~"]) {
      const closed = `show an example such as\n${fence}\nconst a = 1;\n${fence}`;
      const onFirstLine = `${fence}ts\nconst a = 1;`;
      const cases: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
        ["closed, the only item", [closed]],
        ["closed, the first of two", [closed, second]],
        ["closed, the tenth", [...nine, closed]],
        ["on the first line, the only item", [onFirstLine]],
        ["on the first line, the last of two", [second, onFirstLine]],
        ["on the first line, the tenth", [...nine, onFirstLine]],
      ];
      for (const [where, advice] of cases) expect(approvalBlocks(await examComment(advice)), `${fence} ${where}`).toEqual(["paragraph"]);
    }
  });
});
