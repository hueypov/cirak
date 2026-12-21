/**
 * The `cirak` command tree, shared by the `kalfa cirak` plugin (./cli.ts) and the standalone `cirak` bin (./bin.ts).
 *
 *   cirak init --facts                       what code can tell about this repo, as JSON
 *   cirak next --issue N                     run code steps, then print the step an agent or a person must take (JSON)
 *   cirak record --issue N --step S --event E --attempt A    report a child failure
 *   cirak approve|resume --issue N           what a person says; `changes --note` asks for a new plan
 *   cirak answer --issue N --text T          the owner's answer to triage's question
 *   cirak status --issue N                   the lane and its history (JSON)
 *   cirak check --pr N                       run the repo's checks at a PR's head, no lane
 *   cirak config                             the settings in force here, and the files they came from
 *   cirak workspace --issue N --step S --attempt A    a fresh worktree for one agent step; prints its path, and guards a Claude caller there
 *   cirak built --issue N --report-file F --attempt A    verify and save a build
 *   cirak fixed --issue N --report-file F --attempt A    verify and save a fix
 *   cirak operator --issue N                 the operator's T3 target and its fixed prompt (JSON)
 *   cirak rate --issue N --finding K --as W  the owner's word on a finding of the last review: fix or noise
 *   cirak rules                              the rubric's rules, the owner's ratings, and which only advise
 *   cirak report                             every lane on this machine, summed up (JSON)
 *
 * Every lane command runs inside the project's folder (or a worktree of it) and reads the repo from its `origin`.
 * `--repo owner/name` only guards: it must name that same repo.
 */
import { REPORT_SHAPE, reportOf } from "./report.ts";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Console, Effect, Layer, Option, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { switchCi } from "./ci-settings.ts";
import { checkHead, localAt } from "./local-checks.ts";
import { checkPr } from "./check.ts";
import { guard, handedOn, newerCopy } from "./guard.ts";
import { stopLeftIn } from "./strays.ts";
import { committed, type Place, projectRoot, workspace } from "./local.ts";
import { load, loadCommitted, targetOf } from "./config.ts";
import { githubPath, readFacts } from "./facts.ts";
import * as ForgeLive from "./forge.ts";
import { Forge, type Repo, repoText } from "./forge.ts";
import { Event } from "./lane.ts";
import * as LeanLive from "./lean.ts";
import * as StoreLive from "./store.ts";
import { operatorBrief } from "./operator.ts";
import * as Work from "./work.ts";

/** A mistake in how cirak was called: printed as one line, never as a stack. */
class UsageError extends Schema.TaggedError<UsageError>()("UsageError", { why: Schema.String }) {
  override get message() {
    return this.why;
  }
}

const json = (value: unknown) => Console.log(JSON.stringify(value, null, 2));

const gitTop = (cwd: string): string | null => {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
};

const here = () => gitTop(process.cwd()) ?? process.cwd();

const repoFlag = Flag.String("repo").pipe(
  Flag.withDescription("owner/name; must be this folder's repo"),
  Flag.optional,
);
const issueFlag = Flag.Int("issue").pipe(Flag.withDescription("the issue number"));

const target = (repo: Option.Option<string>, issue: number, root = here()) =>
  Effect.gen(function* () {
    const origin = readFacts(root).git.origin;
    const [owner, name] = ((origin && githubPath(origin)) ?? "").split("/");
    if (!owner || !name)
      return yield* Effect.fail(new UsageError({ why: "no GitHub repo here: run cirak inside the project's folder" }));
    const forge = yield* Forge;
    const canonical: Repo = yield* forge.canonical({ owner, name });
    if (Option.isSome(repo)) {
      const [o, n] = repo.value.split("/");
      const asked: Repo = o && n ? yield* forge.canonical({ owner: o, name: n }) : { owner: "", name: "" };
      if (asked.owner !== canonical.owner || asked.name !== canonical.name)
        return yield* Effect.fail(
          new UsageError({ why: `this folder is ${repoText(canonical)}, not ${repo.value}: run cirak in that project's folder` }),
        );
    }
    const config = yield* Effect.try({
      try: () =>
        loadCommitted(committed(root, ".cirak.toml"), `${canonical.owner}/${canonical.name}@main:.cirak.toml`),
      catch: (e) => new UsageError({ why: e instanceof Error ? e.message : String(e) }),
    });
    return { repo: canonical, issue, root, config } satisfies Work.Target;
  });

const live = Layer.mergeAll(ForgeLive.layer, StoreLive.layer, LeanLive.layer);

const init = Command.make(
  "init",
  { facts: Flag.Boolean("facts").pipe(Flag.withDescription("print what code can tell about this repo, as JSON")) },
  ({ facts }) =>
    facts
      ? json(readFacts(here()))
      : Console.log(
          'Setting up a repo is the agent\'s job: say "setup cirak" in a chat. It runs `cirak init --facts`.',
        ),
);

const operatorFlag = Flag.String("operator").pipe(
  Flag.withDescription("the operator's id from `cirak operator`; it must hold the lane"),
  Flag.optional,
);

const next = Command.make("next", { repo: repoFlag, issue: issueFlag, operator: operatorFlag }, ({ repo, issue, operator }) =>
  target(repo, issue).pipe(
    Effect.flatMap((t) => Work.next(t, Option.getOrNull(operator))),
    Effect.flatMap(json),
    Effect.provide(live),
  ),
);

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(Event));

const attemptFlag = Flag.String("attempt").pipe(Flag.withDescription("the attempt from the assignment"));

const record = Command.make(
  "record",
  {
    repo: repoFlag,
    issue: issueFlag,
    attempt: attemptFlag,
    step: Flag.String("step").pipe(Flag.withDescription("the step this result is for, as `next` named it")),
    event: Flag.String("event").pipe(Flag.withDescription("the result, as the brief's JSON")),
  },
  ({ repo, issue, step, event, attempt }) =>
    Effect.gen(function* () {
      const t = yield* target(repo, issue);
      const parsed = yield* Effect.try({
        try: () => decodeEvent(event),
        catch: () =>
          new UsageError({ why: `--event is not a çırak event; use one of the lines the brief gives for ${step}` }),
      });
      const lane = yield* Work.record(t, step, parsed, attempt);
      yield* Console.log(`the lane is at ${lane._tag}`);
    }).pipe(Effect.provide(live)),
);

const reportFlag = Flag.String("report-file").pipe(Flag.withDescription(`a JSON file: ${REPORT_SHAPE}`));

/** Reads and checks the agent's report file. */
const readReport = (file: string) =>
  Effect.gen(function* () {
    const text = yield* Effect.try({
      try: () => readFileSync(file, "utf8"),
      catch: () => new UsageError({ why: `cannot read --report-file ${file}` }),
    });
    const read = reportOf(text);
    return "report" in read ? read.report : yield* Effect.fail(new UsageError({ why: `${read.refused}. Fix the file, then run this again.` }));
  });

/** A child whose step went to a newer copy saves nothing (./guard.ts, `newerCopy`). */
const ownStep = Effect.suspend(() => {
  const newer = newerCopy(here());
  return newer === null ? Effect.void : Effect.fail(new UsageError({ why: handedOn(newer) }));
});

const built = Command.make("built", { repo: repoFlag, issue: issueFlag, report: reportFlag, attempt: attemptFlag }, ({ repo, issue, report, attempt }) =>
  Effect.gen(function* () {
    yield* ownStep;
    const t = yield* target(repo, issue);
    const lane = yield* Work.built(t, here(), yield* readReport(report), attempt);
    // Stop anything the child left running, even if its output was discarded.
    stopLeftIn([here()]);
    yield* Console.log(`the lane is at ${lane._tag}`);
  }).pipe(Effect.provide(live)),
);

const fixed = Command.make("fixed", { repo: repoFlag, issue: issueFlag, report: reportFlag, attempt: attemptFlag }, ({ repo, issue, report, attempt }) =>
  Effect.gen(function* () {
    yield* ownStep;
    const copy = here();
    // Validate the child's work in its guarded copy, but publish through the project's own origin.
    const root = yield* Effect.try({
      try: () => projectRoot(copy),
      catch: (e) => new UsageError({ why: e instanceof Error ? e.message : String(e) }),
    });
    const t = yield* target(repo, issue, root);
    const lane = yield* Work.fixed(t, copy, yield* readReport(report), attempt);
    stopLeftIn([copy]);
    yield* Console.log(`the lane is at ${lane._tag}`);
  }).pipe(Effect.provide(live)),
);

const person = (name: "approve" | "resume") =>
  Command.make(
    name,
    {
      repo: repoFlag,
      issue: issueFlag,
      recheck: Flag.Boolean("recheck").pipe(
        Flag.withDescription("resume only: run the checks again first, after fixing main or a check"),
        Flag.withDefault(false),
      ),
    },
    ({ repo, issue, recheck }) =>
      target(repo, issue).pipe(
        Effect.flatMap((t) => Work.say(t, name === "resume" && recheck ? "recheck" : name)),
        Effect.flatMap((lane) => Console.log(`the lane is at ${lane._tag}`)),
        Effect.provide(live),
      ),
  );

const answer = Command.make(
  "answer",
  {
    repo: repoFlag,
    issue: issueFlag,
    text: Flag.String("text").pipe(Flag.withDescription("the owner's answer to triage's question, in their words")),
  },
  ({ repo, issue, text }) =>
    target(repo, issue).pipe(
      Effect.flatMap((t) => Work.say(t, { answer: text })),
      Effect.flatMap((lane) => Console.log(`the lane is at ${lane._tag}`)),
      Effect.provide(live),
    ),
);

const changes = Command.make(
  "changes",
  {
    repo: repoFlag,
    issue: issueFlag,
    note: Flag.String("note").pipe(Flag.withDescription("what to change in the plan")),
  },
  ({ repo, issue, note }) =>
    target(repo, issue).pipe(
      Effect.flatMap((t) => Work.say(t, { changes: note })),
      Effect.flatMap((lane) => Console.log(`the lane is at ${lane._tag}`)),
      Effect.provide(live),
    ),
);

const rate = Command.make(
  "rate",
  {
    repo: repoFlag,
    issue: issueFlag,
    finding: Flag.Int("finding").pipe(Flag.withDescription("the finding's number in the last review's comment")),
    as: Flag.Literals("as", ["fix", "noise"] as const).pipe(Flag.withDescription("fix: it was right to block; noise: it was not")),
  },
  ({ repo, issue, finding, as }) =>
    target(repo, issue).pipe(
      Effect.flatMap((t) => Work.rate(t, finding, as)),
      Effect.flatMap(json),
      Effect.provide(live),
    ),
);

const rules = Command.make("rules", { repo: repoFlag }, ({ repo }) =>
  target(repo, 0).pipe(
    Effect.flatMap((t) => Work.rubricRules(t, (file) => committed(t.root, file))),
    Effect.flatMap(json),
    Effect.provide(live),
  ),
);

const status = Command.make("status", { repo: repoFlag, issue: issueFlag }, ({ repo, issue }) =>
  target(repo, issue).pipe(
    Effect.flatMap((t) => Effect.all([Work.status(t), Work.cost(t)])),
    Effect.flatMap(([kept, cost]) => json({ lane: kept.lane, events: kept.events, cost })),
    Effect.provide(live),
  ),
);

const check = Command.make(
  "check",
  { repo: repoFlag, pr: Flag.Int("pr").pipe(Flag.withDescription("the PR number")) },
  ({ repo, pr }) =>
    Effect.gen(function* () {
      const t = yield* target(repo, 0);
      const forge = yield* Forge;
      const info = yield* forge.pr(t.repo, pr);
      if (t.config.github === null) return yield* json(checkPr(t.root, pr, info.head, t.config));
      const run = yield* checkHead(t.root, t.repo, pr, info.head, t.config);
      yield* json({ ...run, verdict: localAt([run], info.head) });
    }).pipe(Effect.provide(ForgeLive.layer)),
);

const ci = Command.make("ci").pipe(
  Command.withSubcommands([
    Command.make("hosted", {}, () => Effect.sync(() => switchCi(here(), null))),
    Command.make("local", { github: Flag.Literals("github", ["every", "required", "none"] as const) },
      ({ github }) => Effect.sync(() => switchCi(here(), github))),
  ]),
);

const config = Command.make("config", {}, () => json(load(here())));

const work = Command.make(
  "workspace",
  {
    repo: repoFlag,
    issue: issueFlag,
    attempt: attemptFlag,
    step: Flag.String("step").pipe(Flag.withDescription("the step, as `next` named it")),
  },
  ({ repo, issue, step, attempt }) =>
    Effect.gen(function* () {
      const t = yield* target(repo, issue);
      const kept = yield* Work.status(t);
      const lane = kept.lane;
      if (lane._tag !== step)
        return yield* Effect.fail(new UsageError({ why: `the lane is at ${lane._tag}, not ${step}` }));
      yield* Work.checkAttempt(t, kept, attempt);
      const home = { issue, branch: Work.branchOf(t) };
      const place: Place =
        lane._tag === "Fix"
          ? {
              _tag: "Lane", home: { ...home, published: lane.pr !== null },
              ...(lane.reconcile && { reconcile: lane.reconcile }),
              ...(lane.problem.from === "review" && lane.problem.tests && { tests: lane.problem.tests }),
            }
          : lane._tag === "Build" && (lane.task > 0 || lane.brief.tests !== null)
            ? { _tag: "Lane", home: { ...home, published: false } }
            : { _tag: "Default" };
      const path = yield* Effect.try({
        try: () => workspace(t.root, t.repo, issue, step, place, kept.revision),
        catch: (e) => new UsageError({ why: e instanceof Error ? e.message : String(e) }),
      });
      // The child is guarded in its copy from here on (./guard.ts), by its agent's session id.
      for (const session of [process.env.CLAUDE_CODE_SESSION_ID, process.env.CODEX_THREAD_ID])
        if (session !== undefined) guard(session, path);
      yield* Console.log(path);
    }).pipe(Effect.provide(live)),
);

const operator = Command.make(
  "operator",
  {
    repo: repoFlag,
    issue: issueFlag,
    takeOver: Flag.Boolean("take-over").pipe(
      Flag.withDescription("the operator that holds this lane is gone: give the lane to a new one"),
      Flag.withDefault(false),
    ),
  },
  ({ repo, issue, takeOver }) =>
    Effect.gen(function* () {
      const t = yield* target(repo, issue);
      const id = randomUUID();
      yield* Work.claim(t, id, takeOver);
      yield* json({ target: targetOf(t.config.agents.operator.model), task: operatorBrief(t.repo, t.issue, id) });
    }).pipe(Effect.provide(live)),
);

const report = Command.make("report", {}, () =>
  Effect.gen(function* () {
    yield* json(yield* Work.report(load(here())));
  }).pipe(Effect.provide(StoreLive.layer)),
);

const close = Command.make(
  "close",
  {
    repo: repoFlag,
    issue: issueFlag,
    why: Flag.String("why").pipe(Flag.withDescription("why the lane ends: posted on the issue")),
    keepIssue: Flag.Boolean("keep-issue").pipe(
      Flag.withDescription("leave the issue open, so a new lane can start on it (default: close it as not planned)"),
      Flag.withDefault(false),
    ),
  },
  ({ repo, issue, why, keepIssue }) =>
    target(repo, issue).pipe(
      Effect.flatMap((t) => Work.say(t, { close: why, keepIssue })),
      Effect.flatMap((lane) => Console.log(`the lane is at ${lane._tag}`)),
      Effect.provide(live),
    ),
);

export const command = Command.make("cirak").pipe(
  Command.withSubcommands([
    init,
    next,
    record,
    built,
    fixed,
    rate,
    rules,
    report,
    answer,
    person("approve"),
    changes,
    person("resume"),
    close,
    status,
    check,
    ci,
    config,
    operator,
    work,
  ]),
);
