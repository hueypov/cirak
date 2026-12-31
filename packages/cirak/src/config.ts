/**
 * çırak's settings, decided key by key. For the models (`[agents.*]`) the user file (`~/.config/cirak/config.toml`)
 * wins, then the repo's `.cirak.toml`, then the code's defaults. For everything else the repo's file wins, then the user
 * file, then the defaults. An unknown key or a value that does not fit is refused with its file and key, so a typo is
 * never quietly ignored.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Option, Schema } from "effect";
import { parse } from "smol-toml";
import type { Rules } from "./lane.ts";

/**
 * This çırak's version: a plain whole number, which a repo's `[cirak] minimum` is compared with. Raise it by one when you
 * change behaviour that people in one repo rely on each other to have, and add a line to the README's list of versions
 * ("Two people in one repo"). 1: has this check, and claims the issue at a start.
 */
export const CIRAK_VERSION: number = 1;

/** The steps an agent runs, and the operator that relays them. */
/** `tests`: the test writer, run lean (tea's test_writer): it writes tests for the plan's properties and answers mutants. */
export const AGENT_STEPS = ["operator", "triage", "plan", "tests", "build", "fix", "review"] as const;
export type AgentStep = (typeof AGENT_STEPS)[number];

/** `provider:model`, as T3 names them: `claude:claude-opus-5-5`, `codex:gpt-6-luna`. */
const ModelId = Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-zA-Z0-9-]+:[^\s:]+$/)));
const Command = Schema.NonEmptyArray(Schema.NonEmptyString);
const strict = { onExcessProperty: "error" } as const;

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

const Agent = Schema.Struct({
  model: Schema.optionalKey(ModelId),
  backup: Schema.optionalKey(ModelId),
  /** Dollars one lean run of this step may spend before it is stopped. */
  budget: Schema.optionalKey(Schema.Number.pipe(Schema.check(Schema.isGreaterThan(0)))),
  effort: Schema.optionalKey(Schema.Literals(EFFORTS)),
});

const GithubChecks = Schema.Literals(["every", "required", "none"]);
export type GithubChecks = typeof GithubChecks.Type;

/** `minimum`: the oldest çırak the repo accepts. `decodeText` checks it, so it is not part of `Config`. */
const Cirak = Schema.Struct({ minimum: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)))) });

/** One file's shape: every key optional, none unknown. */
const File = Schema.Struct({
  cirak: Schema.optionalKey(Cirak),
  git: Schema.optionalKey(Schema.Struct({ prefix: Schema.optionalKey(Schema.String) })),
  agents: Schema.optionalKey(
    Schema.Struct(Object.fromEntries(AGENT_STEPS.map((step) => [step, Schema.optionalKey(Agent)])) as {
      [K in AgentStep]: Schema.optionalKey<typeof Agent>;
    }),
  ),
  checks: Schema.optionalKey(
    Schema.Struct({
      github: Schema.optionalKey(GithubChecks),
      install: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
      within: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)))),
      run: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.NonEmptyString, run: Command }))),
    }),
  ),
  ship: Schema.optionalKey(
    Schema.Struct({
      ask: Schema.optionalKey(Schema.Boolean),
      method: Schema.optionalKey(Schema.Literals(["merge", "squash", "rebase"])),
    }),
  ),
  fix: Schema.optionalKey(Schema.Struct({ rounds: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 20 })))) })),
  exam: Schema.optionalKey(Schema.Struct({ paths: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)) })),
  tests: Schema.optionalKey(
    Schema.Struct({
      run: Schema.optionalKey(Command),
      includes: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString)),
    }),
  ),
  mutation: Schema.optionalKey(
    Schema.Struct({
      on: Schema.optionalKey(Schema.Boolean),
      most: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 1000 })))),
      typecheck: Schema.optionalKey(Command),
      tests: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString)),
    }),
  ),
});
type File = typeof File.Type;

export type Model = {
  readonly model: string;
  readonly backup: string;
  /** Dollars a lean run may spend; null: no cap. */
  readonly budget: number | null;
  /** null: the model's own default. */
  readonly effort: Effort | null;
};

/** What T3's `delegate_task` takes as `target`. */
export type Target = { readonly providerInstanceId: string; readonly model: string };

/** T3 names Claude's provider `claudeAgent`; every other provider goes by the name the id uses. */
const T3_PROVIDER: Readonly<Record<string, string>> = { claude: "claudeAgent" };

export const targetOf = (id: string): Target => {
  const at = id.indexOf(":");
  const provider = id.slice(0, at);
  return { providerInstanceId: T3_PROVIDER[provider] ?? provider, model: id.slice(at + 1) };
};

export type Config = {
  readonly prefix: string;
  readonly agents: Readonly<Record<AgentStep, Model>>;
  readonly install: ReadonlyArray<string>;
  readonly github: GithubChecks | null;
  readonly checks: ReadonlyArray<{ readonly name: string; readonly run: ReadonlyArray<string> }>;
  /** Seconds each check may run. */
  readonly within: number;
  readonly ship: { readonly ask: boolean; readonly method: "merge" | "squash" | "rebase" };
  /** Fix rounds before the lane stops and the owner chooses. One, where tea's MAX_ROUNDS allows two (machine.ts:91; owner, issue #96). */
  readonly rounds: number;
  /** More files that judge the work, beyond çırak's own list (exam.ts): changing one waits on the owner. */
  readonly exam: ReadonlyArray<string>;
  /**
   * `[tests]`, tea's `[test_writer]`. `run`: the command that runs the repo's vitest tests and writes vitest's JSON report
   * where `{out}` stands, from the repo's root. Set, it turns on tests first (testwriter.ts) and the mutation step. Null:
   * neither runs. `includes`: where the test writer may add files.
   */
  readonly tests: { readonly run: ReadonlyArray<string> | null; readonly includes: ReadonlyArray<string> };
  /**
   * `[mutation]`: after the checks pass, StrykerJS on the lines the change added (mutation.ts); every mutant that lives
   * goes to the test writer. `most`: the sample's size. `typecheck`: the repo's typecheck, which rejects a mutant no
   * build could ship; null: none is rejected. `tests`: globs from the repo's root of the test files Stryker runs, as
   * tea's stryker.config.json `testFiles` (it leaves out tests that read files as text, which Stryker rewrites); null:
   * every test.
   */
  readonly mutation: {
    readonly on: boolean;
    readonly most: number;
    readonly typecheck: ReadonlyArray<string> | null;
    readonly tests: ReadonlyArray<string> | null;
  };
  /** Where each value came from, for `cirak config`. */
  readonly files: ReadonlyArray<string>;
};

const OPUS = "claude:claude-opus-5-5";
export const defaults: Config = {
  prefix: "",
  agents: {
    operator: { model: "claude:claude-haiku-5-5", backup: OPUS, budget: null, effort: null },
    triage: { model: "claude:claude-haiku-5-5", backup: OPUS, budget: 0.1, effort: null },
    tests: { model: OPUS, backup: OPUS, budget: 2, effort: null },
    plan: { model: OPUS, backup: OPUS, budget: 1, effort: null },
    build: { model: "codex:gpt-6-luna", backup: OPUS, budget: null, effort: null },
    fix: { model: "codex:gpt-6-luna", backup: OPUS, budget: null, effort: null },
    // High effort: on IngredientScanner#13's first head, medium passed a real bug that high caught ($0.27 vs $0.34).
    review: { model: OPUS, backup: OPUS, budget: 1, effort: "high" },
  },
  install: [],
  github: null,
  checks: [],
  within: 1200,
  ship: { ask: false, method: "squash" },
  rounds: 1,
  exam: [],
  tests: { run: null, includes: ["**/*.test.ts", "fixtures/**"] },
  mutation: { on: true, most: 150, typecheck: null, tests: null },
  files: [],
};

export class ConfigError extends Error {
  readonly _tag = "ConfigError";
}

export const userFile = () => join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "cirak", "config.toml");
export const repoFile = (root: string) => join(root, ".cirak.toml");

const decodeFile = Schema.decodeUnknownSync(File);

/** Reads only `[cirak] minimum`, past any key this çırak does not know. None: not set, or not valid, which `decodeFile` refuses. */
const decodeMinimum = Schema.decodeUnknownOption(Schema.Struct({ cirak: Cirak }));

const refuseOlder = (parsed: unknown): void => {
  const minimum = Option.getOrUndefined(decodeMinimum(parsed))?.cirak.minimum;
  if (minimum !== undefined && minimum > CIRAK_VERSION)
    throw new ConfigError(
      `needs çırak version ${minimum} or newer, and this one is ${CIRAK_VERSION}. Update it: run \`git pull\` and \`pnpm install\` in your çırak folder, then try again.`,
    );
};

const decodeText = (text: string, label: string): File => {
  try {
    const parsed = parse(text);
    // Before the strict decode: a repo that needs a newer çırak may also use keys only that one knows.
    refuseOlder(parsed);
    return decodeFile(parsed, strict);
  } catch (error) {
    throw new ConfigError(`${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
};

export const readFile = (path: string): File | null =>
  existsSync(path) ? decodeText(readFileSync(path, "utf8"), path) : null;

/** Lays one file's `[agents.*]` over the models: each key it sets wins. */
const layerAgents = (agents: Config["agents"], file: File | null): Config["agents"] =>
  Object.fromEntries(AGENT_STEPS.map((step) => [step, { ...agents[step], ...file?.agents?.[step] }])) as Config["agents"];

/** Lays one file over a config: each key it sets wins. `settings` below decides the order of the files. */
export const layer = (config: Config, file: File, path: string): Config => ({
  prefix: file.git?.prefix ?? config.prefix,
  agents: layerAgents(config.agents, file),
  install: file.checks?.install ?? config.install,
  github: file.checks?.github ?? null,
  checks: file.checks?.run ?? config.checks,
  within: file.checks?.within ?? config.within,
  ship: { ask: file.ship?.ask ?? config.ship.ask, method: file.ship?.method ?? config.ship.method },
  rounds: file.fix?.rounds ?? config.rounds,
  exam: file.exam?.paths ?? config.exam,
  tests: { run: file.tests?.run ?? config.tests.run, includes: file.tests?.includes ?? config.tests.includes },
  mutation: {
    on: file.mutation?.on ?? config.mutation.on,
    most: file.mutation?.most ?? config.mutation.most,
    typecheck: file.mutation?.typecheck ?? config.mutation.typecheck,
    tests: file.mutation?.tests ?? config.mutation.tests,
  },
  files: [...config.files, path],
});

/**
 * The one order of the files: the defaults, the user file, then the repo's, and the user file's `[agents.*]` keys once
 * more on top. A repo's models are only a fallback; every other setting it shares wins. `checks.github` is the repo's alone.
 */
const settings = (repo: File | null, path: string): Config => {
  const user = readFile(userFile());
  const base = user === null ? defaults : { ...layer(defaults, user, userFile()), github: null };
  if (repo === null) return base;
  const shared = layer(base, repo, path);
  return { ...shared, agents: layerAgents(shared.agents, user) };
};

/** The settings for a checkout on disk: its `.cirak.toml` as it is now over the user file, but the user file's models first. */
export const load = (root: string): Config => settings(readFile(repoFile(root)), repoFile(root));

/** The settings a lane runs on: as `load`, with `.cirak.toml` as committed on the default branch. */
export const loadCommitted = (text: string | null, label: string): Config =>
  settings(text === null ? null : decodeText(text, label), label);

export const rulesOf = (config: Config): Rules => ({
  rounds: config.rounds,
  askBeforeShip: config.ship.ask,
  testsFirst: config.tests.run !== null,
  mutation: config.tests.run !== null && config.mutation.on,
});
