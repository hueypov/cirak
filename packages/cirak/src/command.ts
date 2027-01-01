/**
 * The `cirak` command tree, shared by the `kalfa cirak` plugin (./cli.ts) and the standalone `cirak` bin (./bin.ts).
 *
 *   cirak init --facts                       what code can tell about this repo, as JSON
 *   cirak next --issue N                     run code steps, then print the step an agent or a person must take (JSON)
 *   cirak record --issue N --step S --event  an agent's result for its step
 *   cirak approve|resume --issue N           what a person says; `changes --note` asks for a new plan
 *   cirak changes --issue N --replan --note W  at the rule changes' PR: back to planning
 *   cirak approve --issue N --size S         the yes to a plan, with the owner's own call on its size: small or full
 *   cirak cut --issue N --note W [--drop c2,c3]  at a stop: leave part of the scope out, and fix the rest once
 *   cirak cut --issue N --note W --drop P,P  at the rule changes' PR: drop those listed rule changes
 *   cirak answer --issue N --text T          the owner's answer to triage's question
 *   cirak status --issue N                   the lane and its history (JSON)
 *   cirak check --pr N                       run the repo's checks at a PR's head, no lane
 *   cirak config                             the settings in force here, and the files they came from
 *   cirak workspace --issue N --step S       the worktree for one agent step; prints its path, and guards the calling agent there.
 *                                            One session keeps its copy: asking again prints the same path. Refused
 *                                            when a call that started later already has the step
 *   (each command that moves a lane is refused once someone else has its issue on GitHub: ./takeover.ts)
 *   cirak built --issue N --report-file F    the builder is done: save its commits on the lane, keep Built
 *   cirak fixed --issue N --report-file F    the fixer is done: save it on the lane (push, once the PR is open), keep Fixed
 *   cirak operator --issue N                 claim the issue on GitHub, then the operator's T3 target and its fixed prompt (JSON)
 *   cirak operator --issue N --take-issue L,L  the same, taking the issue over from the people named, by GitHub login.
 *                                            Refused unless the others assigned to it are exactly those
 *   cirak operator --issue N --fresh | --continue B  the answer a new lane needs when the issue has a work branch on GitHub:
 *                                            start fresh on a branch of its own, or continue from branch B
 *   cirak operator --issue N --base B        start the new lane on branch B, not on the default branch: refused when GitHub
 *                                            has no such branch, its PR has ended, or the lane has steps already
 *   cirak share --issue N                    the owner's word to put the lane's saved commits on its branch on GitHub, with no PR.
 *                                            Refused when no check named gitleaks exists or it fails, or someone else has the issue
 *   cirak share --issue N --public           the same in a repo anyone can read; without the flag it only warns there
 *   cirak rate --issue N --finding K --as W  the owner's word on a finding of the last review: fix or noise
 *   cirak rules                              the rubric's rules, the owner's ratings, and which only advise
 *   cirak who                                who is working on what in this repo, read from GitHub alone (JSON)
 *   cirak report                             every lane on this machine, summed up (JSON)
 *
 * Every lane command runs inside the project's folder (or a worktree of it) and reads the repo from its `origin`.
 * `--repo owner/name` only guards: it must name that same repo.
 */
import { REPORT_SHAPE, reportOf } from "./report.ts";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Console, Effect, Layer, Logger, Option, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { switchCiByPr } from "./ci-pr.ts";
import { switchCi } from "./ci-settings.ts";
import { checkHead, localAt } from "./local-checks.ts";
import { checkPr, waitFor } from "./check.ts";
import { callerOf, guard, handedOn, newerCopy } from "./guard.ts";
import { stopLeftIn } from "./strays.ts";
import { committed, textAt, workspace } from "./local.ts";
import { ConfigError, type GithubChecks, load, loadCommitted, targetOf } from "./config.ts";
import { githubPath, readFacts } from "./facts.ts";
import * as ForgeLive from "./forge.ts";
import { Forge, type Repo, repoText } from "./forge.ts";
import { Event } from "./lane.ts";
import * as LeanLive from "./lean.ts";
import * as StoreLive from "./store.ts";
import { operatorBrief } from "./operator.ts";
import { share as shareLane } from "./share.ts";
import * as Work from "./work.ts";

/** A mistake in how cirak was called: printed as one line, never as a stack. */
class UsageError extends Schema.TaggedError<UsageError>()("UsageError", { why: Schema.String }) {
  override get message() {
    return this.why;
  }
}

/** Runs what loads the settings. Ones that do not load are refused in one line; anything else it throws stays a bug. */
const withSettings = <A>(run: () => A): Effect.Effect<A, ConfigError> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(run());
    } catch (error) {
      return error instanceof ConfigError ? Effect.fail(error) : Effect.die(error);
    }
  });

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

const target = (repo: Option.Option<string>, issue: number) =>
  Effect.gen(function* () {
    const root = here();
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
    const settingsOf = (text: string | null, branch = "main") => loadCommitted(text, `${canonical.owner}/${canonical.name}@${branch}:.cirak.toml`);
    const config = yield* Effect.try({
      try: () => settingsOf(committed(root, ".cirak.toml")),
      catch: (e) => new UsageError({ why: e instanceof Error ? e.message : String(e) }),
    });
    return { repo: canonical, issue, root, config, settingsAt: (sha, branch) => settingsOf(textAt(root, sha, ".cirak.toml"), branch) } satisfies Work.Target;
  });

// Warnings go to stderr: a caller reads stdout as JSON.
const live = Layer.mergeAll(ForgeLive.layer, StoreLive.layer, LeanLive.layer, Layer.succeed(Logger.LogToStderr, true));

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
    // Run by hand, this may be what starts the lane. With an id, `cirak operator` has claimed the issue already.
    Effect.tap((t) => (Option.isNone(operator) ? Work.start(t, null, { operator: false, issue: null }) : Effect.void)),
    Effect.flatMap((t) => Work.next(t, Option.getOrNull(operator))),
    Effect.flatMap(json),
    Effect.provide(live),
  ),
);

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(Event));

const record = Command.make(
  "record",
  {
    repo: repoFlag,
    issue: issueFlag,
    step: Flag.String("step").pipe(Flag.withDescription("the step this result is for, as `next` named it")),
    event: Flag.String("event").pipe(Flag.withDescription("the result, as the brief's JSON")),
  },
  ({ repo, issue, step, event }) =>
    Effect.gen(function* () {
      const t = yield* target(repo, issue);
      const parsed = yield* Effect.try({
        try: () => decodeEvent(event),
        catch: () =>
          new UsageError({ why: `--event is not a çırak event; use one of the lines the brief gives for ${step}` }),
      });
      const lane = yield* Work.record(t, step, parsed);
      yield* Console.log(`recorded ${parsed._tag}; the lane is at ${lane._tag}`);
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

const built = Command.make("built", { repo: repoFlag, issue: issueFlag, report: reportFlag }, ({ repo, issue, report }) =>
  Effect.gen(function* () {
    yield* ownStep;
    const t = yield* target(repo, issue);
    const lane = yield* Work.built(t, here(), yield* readReport(report));
    // The copy's work is saved: what the child left running there stops.
    stopLeftIn([here()]);
    yield* Console.log(`saved your commits; the lane is at ${lane._tag}`);
  }).pipe(Effect.provide(live)),
);

const fixed = Command.make("fixed", { repo: repoFlag, issue: issueFlag, report: reportFlag }, ({ repo, issue, report }) =>
  Effect.gen(function* () {
    yield* ownStep;
    const t = yield* target(repo, issue);
    const lane = yield* Work.fixed(t, here(), yield* readReport(report));
    stopLeftIn([here()]);
    yield* Console.log(`saved your fix; the lane is at ${lane._tag}`);
  }).pipe(Effect.provide(live)),
);

const approve = Command.make(
  "approve",
  {
    repo: repoFlag,
    issue: issueFlag,
    size: Flag.Literals("size", ["small", "full"] as const).pipe(
      Flag.withDescription("with the yes to a plan: the owner's own call on its size"),
      Flag.optional,
    ),
  },
  ({ repo, issue, size }) =>
    target(repo, issue).pipe(
      Effect.flatMap((t) => Work.say(t, Option.isSome(size) ? { approve: size.value } : "approve")),
      Effect.flatMap((lane) => Console.log(`the lane is at ${lane._tag}`)),
      Effect.provide(live),
    ),
);

const resume = Command.make(
  "resume",
  {
    repo: repoFlag,
    issue: issueFlag,
    recheck: Flag.Boolean("recheck").pipe(
      Flag.withDescription("run the checks again first, after fixing main or a check; from a parked build, only when its finished work is committed on the lane"),
      Flag.withDefault(false),
    ),
  },
  ({ repo, issue, recheck }) =>
    target(repo, issue).pipe(
      Effect.flatMap((t) => Work.say(t, recheck ? "recheck" : "resume")),
      Effect.flatMap((lane) => Console.log(`the lane is at ${lane._tag}`)),
      Effect.provide(live),
    ),
);

const answer = Command.make(
  "answer",
  {
    repo: repoFlag,
    issue: issueFlag,
    text: Flag.String("text").pipe(Flag.withDescription("the owner's answer to triage's question, restated in neutral wording")),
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
    note: Flag.String("note").pipe(Flag.withDescription("what to change in what the lane waits on, or with --replan what to plan instead")),
    replan: Flag.Boolean("replan").pipe(
      Flag.withDescription("while the rule changes' PR waits on the owner: go back to planning with the note"),
      Flag.withDefault(false),
    ),
  },
  ({ repo, issue, note, replan }) =>
    target(repo, issue).pipe(
      Effect.flatMap((t) => Work.say(t, { changes: note, ...(replan && { replan }) })),
      Effect.flatMap((lane) => Console.log(`the lane is at ${lane._tag}`)),
      Effect.provide(live),
    ),
);

const cut = Command.make(
  "cut",
  {
    repo: repoFlag,
    issue: issueFlag,
    note: Flag.String("note").pipe(Flag.withDescription("what to leave out and why, restated in neutral wording")),
    drop: Flag.String("drop").pipe(
      Flag.withDescription("what to drop, with commas: at a stop, done-when ids such as c2,c3; at the rule changes' PR, listed paths"),
      Flag.withDefault(""),
    ),
  },
  ({ repo, issue, note, drop }) =>
    target(repo, issue).pipe(
      Effect.flatMap((t) => Work.say(t, { cut: note, drop: drop.split(",").map((id) => id.trim()).filter(Boolean) })),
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

// Without the store: `live` would create its folder and database, and this reads GitHub alone.
const who = Command.make("who", { repo: repoFlag }, ({ repo }) =>
  target(repo, 0).pipe(
    Effect.flatMap((t) => Work.who(t.repo)),
    Effect.flatMap(json),
    Effect.provide(Layer.mergeAll(ForgeLive.layer, Layer.succeed(Logger.LogToStderr, true))),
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
      if (t.config.github === null) return yield* json(yield* waitFor((stop) => checkPr(t.root, pr, info.head, t.config, stop)));
      const run = yield* checkHead(t.root, t.repo, pr, info.head, t.config);
      yield* json({ ...run, verdict: localAt([run], info.head) });
    }).pipe(Effect.provide(ForgeLive.layer)),
);

const hereFlag = Flag.Boolean("here").pipe(
  Flag.withDescription("change the files in the current folder, with no commit and no PR"),
  Flag.withDefault(false),
);

/** Where checks run, switched in a PR; or, `inPlace`, in the current folder's files alone. */
const switched = (github: GithubChecks | null, inPlace: boolean) =>
  Effect.gen(function* () {
    if (inPlace) yield* withSettings(() => switchCi(here(), github));
    else yield* switchCiByPr(here(), github);
  });

const ci = Command.make("ci").pipe(
  Command.withSubcommands([
    Command.make("hosted", { here: hereFlag }, (flags) => switched(null, flags.here)),
    Command.make("local", { github: Flag.Literals("github", ["every", "required", "none"] as const), here: hereFlag },
      (flags) => switched(flags.github, flags.here)),
  ]),
);

const config = Command.make("config", {}, () => withSettings(() => load(here())).pipe(Effect.flatMap(json)));

const work = Command.make(
  "workspace",
  {
    repo: repoFlag,
    issue: issueFlag,
    step: Flag.String("step").pipe(Flag.withDescription("the step, as `next` named it")),
  },
  ({ repo, issue, step }) =>
    Effect.gen(function* () {
      // Before the settings fetch: a call that stalls there started before one that asks meanwhile.
      const startedAt = Date.now();
      const t = yield* target(repo, issue);
      const kept = yield* Work.status(t);
      const lane = kept.lane;
      if (lane._tag !== step)
        return yield* Effect.fail(new UsageError({ why: `the lane is at ${lane._tag}, not ${step}` }));
      const caller = callerOf(process.env);
      const asker = caller === null ? undefined : { caller, turn: kept.events.length };
      const path = yield* Effect.try({
        try: () => workspace(t.root, t.repo, issue, step, Work.placeFor(t, kept), asker, startedAt),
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
    takeIssue: Flag.String("take-issue").pipe(
      Flag.withDescription(
        "the issue is assigned to these people on GitHub (logins, with commas): take it over from them, and say so in a comment. Refused if anyone else is assigned, or one of them no longer is",
      ),
      Flag.filterMap(
        (text) => {
          const logins = text.split(",").map((login) => login.trim().replace(/^@/, "")).filter(Boolean);
          return logins.length > 0 ? Option.some(logins) : Option.none();
        },
        () => "name who to take the issue from, by GitHub login",
      ),
      Flag.optional,
    ),
    fresh: Flag.Boolean("fresh").pipe(
      Flag.withDescription("the issue has a work branch on GitHub: leave it and its PR as they are, and start a new lane on a branch of its own"),
      Flag.withDefault(false),
    ),
    continueFrom: Flag.String("continue").pipe(
      Flag.withDescription("the issue has a work branch on GitHub: start a new lane that continues from this one"),
      Flag.optional,
    ),
    base: Flag.String("base").pipe(
      Flag.withDescription("start the new lane on this branch on GitHub, not on the default branch: its copies, checks and review all use it"),
      Flag.optional,
    ),
  },
  ({ repo, issue, takeOver, takeIssue, fresh, continueFrom, base }) =>
    Effect.gen(function* () {
      if (Option.isSome(base) && Option.isSome(continueFrom))
        return yield* Effect.fail(new UsageError({ why: "give --base <branch> or --continue <branch>, not both" }));
      if (fresh && Option.isSome(continueFrom))
        return yield* Effect.fail(new UsageError({ why: "give --fresh or --continue <branch>, not both" }));
      const work = Option.isSome(continueFrom) ? { continue: continueFrom.value } : fresh ? ("fresh" as const) : undefined;
      const t = yield* target(repo, issue);
      const id = randomUUID();
      yield* Work.start(t, id, { operator: takeOver, issue: Option.getOrNull(takeIssue), ...(work !== undefined && { work }), ...(Option.isSome(base) && { base: base.value }) });
      yield* json({ target: targetOf(t.config.agents.operator.model, t.config.accounts), task: operatorBrief(t.repo, t.issue, id) });
    }).pipe(Effect.provide(live)),
);

const share = Command.make(
  "share",
  {
    repo: repoFlag,
    issue: issueFlag,
    publicOk: Flag.Boolean("public").pipe(
      Flag.withDescription("the repo is public, and the owner agrees that anyone can then read the lane's unreviewed commits"),
      Flag.withDefault(false),
    ),
  },
  ({ repo, issue, publicOk }) =>
    target(repo, issue).pipe(
      Effect.flatMap((t) => shareLane(t, publicOk)),
      Effect.flatMap(({ said }) => Console.log(said)),
      Effect.provide(live),
    ),
);

const report = Command.make("report", {}, () =>
  Effect.gen(function* () {
    yield* json(yield* Work.report(yield* withSettings(() => load(here()))));
  }).pipe(Effect.provide(StoreLive.layer)),
);

const close = Command.make(
  "close",
  {
    repo: repoFlag,
    issue: issueFlag,
    why: Flag.String("why").pipe(Flag.withDescription("why the lane ends: posted on the issue")),
    keepIssue: Flag.Boolean("keep-issue").pipe(
      Flag.withDescription("leave the issue open and remove your own assignment, so a new lane can start on it (default: close it as not planned)"),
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
    who,
    report,
    answer,
    approve,
    changes,
    resume,
    cut,
    close,
    status,
    check,
    ci,
    config,
    operator,
    share,
    work,
  ]),
);
