/**
 * The `cirak` command tree, shared by the `kalfa cirak` plugin (./cli.ts) and the standalone `cirak` bin (./bin.ts).
 *
 *   cirak init --facts                       what code can tell about this repo, as JSON
 *   cirak next --issue N                     run code steps, then print the step an agent or a person must take (JSON)
 *   cirak record --issue N --step S --event  an agent's result for its step
 *   cirak approve|resume --issue N           what a person says; `changes --note` asks for a new plan
 *   cirak status --issue N                   the lane and its history (JSON)
 *   cirak check --pr N                       run the repo's checks at a PR's head, no lane
 *   cirak config                             the settings in force here, and the files they came from
 *   cirak workspace --issue N --step S       a fresh worktree for one agent step; prints its path
 *   cirak operator --issue N                 the operator's T3 target and its fixed prompt (JSON)
 *
 * Every lane command reads the repo from `--repo owner/name`, else from this checkout's `origin`.
 */
import { execFileSync } from "node:child_process";
import { Console, Effect, Layer, Option, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { checkPr } from "./check.ts";
import { committed, ensureClone, type Place, workspace } from "./clone.ts";
import { load, loadCommitted, targetOf } from "./config.ts";
import { githubPath, readFacts } from "./facts.ts";
import * as ForgeLive from "./forge.ts";
import { Forge, type Repo } from "./forge.ts";
import { Event } from "./lane.ts";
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
  Flag.withDescription("owner/name; defaults to this checkout's origin"),
  Flag.optional,
);
const issueFlag = Flag.Int("issue").pipe(Flag.withDescription("the issue number"));

const target = (repo: Option.Option<string>, issue: number) =>
  Effect.gen(function* () {
    const root = here();
    const text = Option.getOrElse(repo, () => {
      const origin = readFacts(root).git.origin;
      return (origin && githubPath(origin)) ?? "";
    });
    const [owner, name] = text.split("/");
    if (!owner || !name)
      return yield* Effect.fail(new UsageError({ why: "no GitHub repo here: pass --repo owner/name" }));
    const forge = yield* Forge;
    const canonical: Repo = yield* forge.canonical({ owner, name });
    const clone = yield* Effect.try({
      try: () => ensureClone(canonical),
      catch: (e) => new UsageError({ why: e instanceof Error ? e.message : String(e) }),
    });
    const config = yield* Effect.try({
      try: () =>
        loadCommitted(committed(clone, ".cirak.toml"), `${canonical.owner}/${canonical.name}@main:.cirak.toml`),
      catch: (e) => new UsageError({ why: e instanceof Error ? e.message : String(e) }),
    });
    return { repo: canonical, issue, root: clone, config } satisfies Work.Target;
  });

const live = Layer.mergeAll(ForgeLive.layer, StoreLive.layer);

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

const next = Command.make("next", { repo: repoFlag, issue: issueFlag }, ({ repo, issue }) =>
  target(repo, issue).pipe(Effect.flatMap(Work.next), Effect.flatMap(json), Effect.provide(live)),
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

const person = (name: "approve" | "resume") =>
  Command.make(
    name,
    {
      repo: repoFlag,
      issue: issueFlag,
      recheck: Flag.Boolean("recheck").pipe(
        Flag.withDescription("resume only: run the checks again first, after fixing main or a check"),
      ),
    },
    ({ repo, issue, recheck }) =>
      target(repo, issue).pipe(
        Effect.flatMap((t) => Work.say(t, name === "resume" && recheck ? "recheck" : name)),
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

const status = Command.make("status", { repo: repoFlag, issue: issueFlag }, ({ repo, issue }) =>
  target(repo, issue).pipe(
    Effect.flatMap(Work.status),
    Effect.flatMap((kept) => json({ lane: kept.lane, events: kept.events })),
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
      yield* json(checkPr(t.root, pr, info.head, t.config));
    }).pipe(Effect.provide(ForgeLive.layer)),
);

const config = Command.make("config", {}, () => json(load(here())));

const work = Command.make(
  "workspace",
  {
    repo: repoFlag,
    issue: issueFlag,
    step: Flag.String("step").pipe(Flag.withDescription("the step, as `next` named it")),
  },
  ({ repo, issue, step }) =>
    Effect.gen(function* () {
      const t = yield* target(repo, issue);
      const kept = yield* Work.status(t);
      const lane = kept.lane;
      if (lane._tag !== step)
        return yield* Effect.fail(new UsageError({ why: `the lane is at ${lane._tag}, not ${step}` }));
      const place: Place =
        lane._tag === "Fix" || lane._tag === "Review" ? { _tag: "Pr", pr: lane.pr } : { _tag: "Default" };
      const path = yield* Effect.try({
        try: () => workspace(t.repo, issue, step, place),
        catch: (e) => new UsageError({ why: e instanceof Error ? e.message : String(e) }),
      });
      yield* Console.log(path);
    }).pipe(Effect.provide(live)),
);

const operator = Command.make("operator", { repo: repoFlag, issue: issueFlag }, ({ repo, issue }) =>
  target(repo, issue).pipe(
    Effect.flatMap((t) =>
      json({ target: targetOf(t.config.agents.operator.model), task: operatorBrief(t.repo, t.issue) }),
    ),
    Effect.provide(ForgeLive.layer),
  ),
);

export const command = Command.make("cirak").pipe(
  Command.withSubcommands([
    init,
    next,
    record,
    person("approve"),
    changes,
    person("resume"),
    status,
    check,
    config,
    operator,
    work,
  ]),
);
