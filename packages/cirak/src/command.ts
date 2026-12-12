/**
 * The `cirak` command tree, shared by the `kalfa cirak` plugin (./cli.ts) and the standalone `cirak` bin (./bin.ts).
 *
 *   cirak init --facts                         what code can tell about this repo, as JSON
 *   cirak spike --repo owner/name --issue N    milestone 0's spike, kept until `next` replaces it
 *
 * spike:
 * Reads one issue through @kalfa/codehost over GitHub, then moves that issue's lane one step
 * (triage → plan → build → review → ship → done) with a @kalfa/program machine whose journal
 * lives on a @kalfa/ledger SQLite file, `.cirak/ledger.db`. Run it again and the lane goes on
 * from where it stopped. Writes nothing to GitHub.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { SettingGroup } from "@kalfa/config";
import { CodeHost, Issue, Read, RepositoryPath, Settings as HostSettings } from "@kalfa/codehost";
import * as CodeHostGitHub from "@kalfa/codehost/github";
import * as GitHub from "@kalfa/github";
import * as GitHubLive from "@kalfa/github/live";
import * as GitHubSettings from "@kalfa/github/Settings";
import * as SqliteLedger from "@kalfa/ledger/sqlite";
import { Program, State } from "@kalfa/program";
import { JournalLedger } from "@kalfa/program/ledger";
import { Console, Effect, Layer, Option, Redacted, Schema, Stream } from "effect";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { readFacts } from "./facts.ts";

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

const STEPS = ["triage", "plan", "build", "review", "ship", "done"] as const;
const Step = Schema.Literals(STEPS);
type Step = typeof Step.Type;

const Advance = Schema.TaggedStruct("advance", {});

// The lane's one state: the step it is on. Starts before triage.
const Current = State.make("current", { schema: Schema.NullOr(Step), defaultValue: () => null });

const next = (step: Step | null): Step => {
  if (step === null) return "triage";
  const at = STEPS.indexOf(step);
  return STEPS[Math.min(at + 1, STEPS.length - 1)]!;
};

// One program per issue, so each issue gets its own journal stream.
const lane = (key: string) =>
  Program.make(key).pipe(
    Program.inputs(Advance, function* () {
      yield* Current.update(next);
    }),
    Program.outputs(Step, function* () {
      return (yield* Current) ?? "triage";
    }),
  );

const App = SettingGroup.make("cirak", ...GitHubSettings.all, ...HostSettings.all);

const token = () =>
  process.env.GITHUB_TOKEN ?? execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();

const hostLayer = Layer.unwrap(
  Effect.map(App, (settings) =>
    CodeHostGitHub.layer(settings).pipe(
      Layer.provide(
        GitHubLive.layer({ login: new GitHub.Login.Token({ token: Redacted.make(token()) }), settings }),
      ),
    ),
  ),
).pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(SettingGroup.layer(App, { version: "0.0.0" })));

const spike = Command.make(
  "spike",
  { repo: Flag.String("repo"), issue: Flag.Int("issue") },
  ({ repo, issue }) =>
    Effect.gen(function* () {
      const repository = Schema.decodeSync(RepositoryPath.RepositoryPath)(repo);
      const id = new Issue.IssueId({ repository, number: Issue.IssueNumber.make(issue) });

      const host = yield* CodeHost.CodeHost;
      const found = yield* host.get(Read.Read.issue(id));
      if (Option.isNone(found)) return yield* Console.log(`no issue ${repo}#${issue}`);
      yield* Console.log(`issue ${repo}#${issue}: ${found.value.title}`);

      mkdirSync(".cirak", { recursive: true });
      const db = new DatabaseSync(".cirak/ledger.db");
      const key = `lane-${repo.replace("/", "-")}-${issue}`;
      const shown = yield* Stream.make(Advance.make({})).pipe(
        lane(key)(),
        Stream.runCollect,
        Effect.provide(JournalLedger.layer()),
        Effect.provide(SqliteLedger.layer(SqliteLedger.fromNodeSqlite(db))),
        Effect.ensuring(Effect.sync(() => db.close())),
      );
      yield* Console.log(`step now: ${[...shown].at(-1)}`);
    }).pipe(Effect.provide(hostLayer)),
);

const facts = Flag.Boolean("facts").pipe(
  Flag.withDescription("Print what code can tell about this repo, as JSON. The setup agent reads it."),
);

const init = Command.make("init", { facts }, ({ facts }) =>
  Effect.gen(function* () {
    if (!facts) {
      return yield* Console.log("Setting up a repo is done by the agent: say \"setup cirak\" in a chat. It runs `cirak init --facts`.");
    }
    const cwd = process.cwd();
    const top = gitTop(cwd);
    yield* Console.log(JSON.stringify(readFacts(top ?? cwd), null, 2));
  }),
);

export const command = Command.make("cirak").pipe(Command.withSubcommands([init, spike]));
