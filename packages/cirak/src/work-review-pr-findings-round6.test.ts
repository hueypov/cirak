import * as MemoryLedger from "@kalfa/ledger/memory";
import { Effect, Layer, Logger } from "effect";
import { FetchHttpClient } from "effect/http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "./config.ts";
import { rulesOf } from "./config.ts";
import { Forge, layer as forgeLayer, type Repo } from "./forge.ts";
import type { Event } from "./lane.ts";
import { type Kept, Store, testLayer } from "./store.ts";
import { move, type Target } from "./work.ts";

const repo: Repo = { owner: "acme", name: "web" };
const ISSUE = 58;
const SHA = "a".repeat(40);

const config = {
  rounds: 3,
  ship: { ask: false },
  tests: { run: null },
  mutation: { on: false },
  checks: [],
} as unknown as Config;
const t: Target = { repo, issue: ISSUE, root: "/nowhere", config };

type Posted = { readonly n: number; readonly body: string; readonly url: string };

const fakeForge = (posted: Array<Posted>) => {
  let id = 1000;
  const no = () => Effect.die("not used in this test");
  return Forge.of({
    canonical: no,
    defaultBranch: no,
    openPr: no,
    prFor: no,
    issue: no,
    issues: no,
    comment: (_repo: Repo, n: number, body: string) => {
      id += 1;
      const url = `https://github.com/acme/web/pull/${n}#issuecomment-${id}`;
      posted.push({ n, body, url });
      return Effect.succeed({ url });
    },
    closeIssue: no,
    setLabel: () => Effect.void,
    pr: no,
    login: no,
    reviews: no,
    checkRuns: no,
    merge: no,
  } as unknown as Forge["Service"]);
};

const storeLayer = () => testLayer.pipe(Layer.provide(MemoryLedger.layer()));
const quiet = Logger.layer([Logger.make(() => {})]);

const run = <A>(effect: Effect.Effect<A, unknown, Store | Forge>) => {
  const posted: Array<Posted> = [];
  const layer = Layer.mergeAll(storeLayer(), quiet);
  return Effect.runPromise(
    effect.pipe(Effect.provideService(Forge, fakeForge(posted)), Effect.provide(layer)) as Effect.Effect<A, unknown, never>,
  ).then((value) => ({ value, posted }));
};

const reach = (events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const rules = rulesOf(config);
    let kept: Kept = yield* store.read(repo, ISSUE, rules);
    for (const e of events) kept = yield* store.append(repo, ISSUE, kept, e, rules);
    return kept;
  });

const C1 = "the parser keeps every line";
const C2 = "the label follows the step";
const toBuild = (doneWhen: ReadonlyArray<string>): ReadonlyArray<Event> => [
  { _tag: "Triaged", doneWhen } as unknown as Event,
  { _tag: "Planned", plan: "the plan" } as unknown as Event,
  { _tag: "PlanApproved" } as unknown as Event,
];
const reviewNoPr: ReadonlyArray<Event> = [...toBuild([C1, C2]), { _tag: "Built" } as Event, { _tag: "ChecksPassed", sha: SHA } as Event];
const examReview: ReadonlyArray<Event> = [
  { _tag: "Triaged", doneWhen: ["it works"] } as unknown as Event,
  { _tag: "Planned", plan: "the plan", exam: [{ path: "AGENTS.md", change: "add a rule", why: "the owner asked" }] } as unknown as Event,
  { _tag: "PlanApproved" } as unknown as Event,
  { _tag: "ExamLanded", pr: 20, sha: SHA, files: ["AGENTS.md"] } as unknown as Event,
];
const on = (posted: ReadonlyArray<Posted>, n: number) => posted.filter((p) => p.n === n);

describe("review on the PR: round 6 findings", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("p1: a failed review on work with no PR posts today's issue text, round suffix on the last advice line and no grades", async () => {
    const event = {
      _tag: "ReviewFailed",
      sha: SHA,
      findings: ["the parser drops a line", "the label is stale", "the test is flaky"],
      advice: ["name the helper better"],
      rows: [
        { id: "c1", version: 1, grade: "pass" },
        { id: "c2", version: 1, grade: "fail" },
      ],
    } as unknown as Event;
    const { value, posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(reviewNoPr);
        return yield* move(t, kept, event);
      }),
    );
    expect((value.lane as { readonly round?: number }).round).toBe(1);
    expect(posted.map((p) => p.n)).toEqual([ISSUE]);
    expect(posted[0]!.body).toBe(
      '**çırak** · Review failed at aaaaaaa (rate a finding with "<number> is noise" or "<number> is right"):\n' +
        "1. the parser drops a line\n2. the label is stale\n3. the test is flaky\n\n" +
        "Advice, not blocking:\n4. name the helper better (fix round 1)",
    );
  });

  it("p3: a review-made exam redo's issue count follows its stored findings when the note's bullets say otherwise", async () => {
    const findings = ["the rule is too broad", "the rule has no example:\n- add one for lists\n- add one for tables"];
    const note = `a review of the rule changes found:\n- the rule is too broad\n- the rule has no example:\n- add one for lists\n- add one for tables`;
    const redo = { _tag: "ExamRedo", note, findings } as unknown as Event;
    const { posted } = await run(
      Effect.gen(function* () {
        const kept = yield* reach(examReview);
        return yield* move(t, kept, redo);
      }),
    );
    expect(on(posted, 20)).toHaveLength(1);
    const onIssue = on(posted, ISSUE);
    expect(onIssue).toHaveLength(1);
    expect(onIssue[0]!.body).toMatch(/\b2 findings\b/);
    expect(onIssue[0]!.body).not.toMatch(/\b4 findings\b/);
    expect(onIssue[0]!.body).not.toMatch(/\b5 findings\b/);
  });

  it("p4: through the real GitHub adapter, the issue line links to the html_url GitHub returned for the PR comment", async () => {
    vi.stubEnv("GITHUB_TOKEN", "test-token");
    const comments: Array<{ readonly n: number; readonly body: string; readonly url: string }> = [];
    let id = 7000;
    const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const text =
        init?.body !== undefined && init?.body !== null
          ? await new Response(init.body as BodyInit).text()
          : input instanceof Request
            ? await input.text()
            : "";
      const json = (status: number, value: unknown) =>
        new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
      const m = /\/repos\/acme\/web\/issues\/(\d+)\/comments(?:\?|$)/.exec(url);
      if (method === "POST" && m) {
        id += 1;
        const n = Number(m[1]);
        const html = `https://github.example/acme/web/pull/${n}#issuecomment-${id}-distinct`;
        const body = (JSON.parse(text || "{}") as { body?: string }).body ?? "";
        comments.push({ n, body, url: html });
        return json(201, { id, html_url: html });
      }
      return json(200, []);
    };
    vi.stubGlobal("fetch", fakeFetch);
    const event = {
      _tag: "ReviewFailed",
      sha: SHA,
      findings: ["the parser drops a line", "the label is stale", "the test is flaky"],
    } as unknown as Event;
    const program = Effect.gen(function* () {
      const kept = yield* reach([...toBuild([C1, C2]), { _tag: "Built", pr: 12 } as Event, { _tag: "ChecksPassed", sha: SHA } as Event]);
      return yield* move(t, kept, event);
    });
    const fetchRef = (FetchHttpClient as unknown as { readonly Fetch?: unknown }).Fetch;
    const withFetch = (fetchRef
      ? program.pipe(Effect.provideService(fetchRef as never, fakeFetch as never))
      : program) as Effect.Effect<unknown, unknown, Store | Forge>;
    await Effect.runPromise(
      withFetch.pipe(Effect.provide(Layer.mergeAll(forgeLayer, storeLayer(), quiet))) as Effect.Effect<unknown, unknown, never>,
    );
    const onPr = comments.filter((c) => c.n === 12);
    const onIssue = comments.filter((c) => c.n === ISSUE);
    expect(onPr).toHaveLength(1);
    expect(onIssue).toHaveLength(1);
    expect(onIssue[0]!.body).toContain(onPr[0]!.url);
    expect(onIssue[0]!.body).not.toContain("]()");
  });

  it("p5: through the real GitHub adapter, an empty html_url for the PR comment sends the full review to the issue", async () => {
    vi.stubEnv("GITHUB_TOKEN", "test-token");
    const comments: Array<{ readonly n: number; readonly body: string }> = [];
    const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const text =
        init?.body !== undefined && init?.body !== null
          ? await new Response(init.body as BodyInit).text()
          : input instanceof Request
            ? await input.text()
            : "";
      const json = (status: number, value: unknown) =>
        new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
      const m = /\/repos\/acme\/web\/issues\/(\d+)\/comments(?:\?|$)/.exec(url);
      if (method === "POST" && m) {
        const n = Number(m[1]);
        comments.push({ n, body: (JSON.parse(text || "{}") as { body?: string }).body ?? "" });
        return json(201, { id: 7001, html_url: n === 12 ? "" : `https://github.example/acme/web/issues/${n}#issuecomment-7002` });
      }
      return json(200, []);
    };
    vi.stubGlobal("fetch", fakeFetch);
    const findings = ["the parser drops a line", "the label is stale", "the test is flaky"];
    const event = { _tag: "ReviewFailed", sha: SHA, findings } as unknown as Event;
    const program = Effect.gen(function* () {
      const kept = yield* reach([...toBuild([C1, C2]), { _tag: "Built", pr: 12 } as Event, { _tag: "ChecksPassed", sha: SHA } as Event]);
      return yield* move(t, kept, event);
    });
    const fetchRef = (FetchHttpClient as unknown as { readonly Fetch?: unknown }).Fetch;
    const withFetch = (fetchRef
      ? program.pipe(Effect.provideService(fetchRef as never, fakeFetch as never))
      : program) as Effect.Effect<unknown, unknown, Store | Forge>;
    await Effect.runPromise(
      withFetch.pipe(Effect.provide(Layer.mergeAll(forgeLayer, storeLayer(), quiet))) as Effect.Effect<unknown, unknown, never>,
    );
    const onIssue = comments.filter((c) => c.n === ISSUE);
    expect(onIssue).toHaveLength(1);
    for (const f of findings) expect(onIssue[0]!.body).toContain(f);
    expect(onIssue[0]!.body).not.toContain("]()");
  });
});
