/**
 * çırak's settings, decided key by key. For the models (`[agents.*]`) the user file (`~/.config/cirak/config.toml`)
 * wins, then the repo's `.cirak.toml`, then the code's defaults. For everything else the repo's file wins, then the user
 * file, then the defaults. `[accounts.*]` is read from the user file alone. An unknown key or a value that does not fit
 * is refused in one line with its file and key, so a typo is never quietly ignored. A file that cannot be read is refused too.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Option, Result, Schema, SchemaIssue } from "effect";
import { parse, TomlError } from "smol-toml";
import type { Rules } from "./lane.ts";

/**
 * This çırak's version: a plain whole number, which a repo's `[cirak] minimum` is compared with. Raise it by one when you
 * change behaviour that people in one repo rely on each other to have, and add a line to the README's list of versions
 * ("Two people in one repo"). 1: has this check, and claims the issue at a start. 2: stops a lane
 * once someone else has its issue.
 */
export const CIRAK_VERSION: number = 2;

/** The steps an agent runs, and the operator that relays them. */
/** `tests`: the test writer, run lean (tea's test_writer): it writes tests for the plan's properties and answers mutants. */
export const AGENT_STEPS = ["operator", "triage", "plan", "tests", "build", "fix", "review"] as const;
export type AgentStep = (typeof AGENT_STEPS)[number];

/** `provider:model`, where the provider is `claude`, `codex` or a named account: `codex:gpt-6-luna`, `second:claude-opus-5-5`. */
const ModelId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-zA-Z0-9_-]+:[^\s:]+$/, { message: "must be written <claude, codex or an account>:<model>" })),
);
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

const PROVIDERS = ["claude", "codex"] as const;
type Provider = (typeof PROVIDERS)[number];

/** One `[accounts.<name>]`, as the user file writes it. */
const AccountKeys = Schema.Struct({
  provider: Schema.optionalKey(Schema.Literals(PROVIDERS)),
  t3: Schema.optionalKey(Schema.NonEmptyString),
  config_dir: Schema.optionalKey(
    Schema.String.pipe(Schema.check(Schema.isPattern(/^(~\/|\/)/, { message: "must be a full path, starting with / or ~/" }))),
  ),
});
type AccountKey = keyof typeof AccountKeys.Type;

/** One file's shape: every key optional, none unknown. */
const File = Schema.Struct({
  accounts: Schema.optionalKey(Schema.Record(Schema.String, AccountKeys)),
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

/** A second login, named by the person who has it. */
export type Account = {
  /** The program that runs lean steps; null when not set. */
  readonly provider: Provider | null;
  /** T3's provider id; null when not set. */
  readonly t3: string | null;
  /** Full path of the login folder, `~/` already expanded; null when not set. */
  readonly configDir: string | null;
};
export type Accounts = Readonly<Record<string, Account>>;

/** The part of a model id before the `:`. */
const providerOf = (id: string): string => id.slice(0, id.indexOf(":"));

/** The named account of a model id; null for `claude:` and `codex:`. Own keys only: `constructor:x` names no account. */
export const accountOf = (id: string, accounts: Accounts = {}): Account | null =>
  Object.hasOwn(accounts, providerOf(id)) ? accounts[providerOf(id)]! : null;

/** What T3's `delegate_task` takes as `target`. */
export type Target = { readonly providerInstanceId: string; readonly model: string };

/** T3 names Claude's provider `claudeAgent`, and Codex's by the name the id uses. A named account says its own T3 id. */
const T3_PROVIDER: Readonly<Record<string, string>> = { claude: "claudeAgent" };

/** `accounts` left out: only `claude` and `codex` are known. */
export const targetOf = (id: string, accounts: Accounts = {}): Target => {
  const provider = providerOf(id);
  return {
    providerInstanceId: accountOf(id, accounts)?.t3 ?? T3_PROVIDER[provider] ?? provider,
    model: id.slice(provider.length + 1),
  };
};

export type Config = {
  readonly prefix: string;
  /** The user file's `[accounts.*]`, by name. `claude` and `codex` are not among them. */
  readonly accounts: Accounts;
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
  accounts: {},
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

/** Whose file it is: only a person's own may name accounts. */
type Whose = "user" | "repo";

/**
 * Where settings that do not load are put right. `repo`: in the repo's file. `user`: in the person's own file. `cirak`:
 * by updating this çırak. `account`: the repo's file uses an account this machine lacks, so in either file.
 */
export type FixIn = Whose | "cirak" | "account";

/** Settings that do not load. Always one line, whatever the message or a key in it holds. */
export class ConfigError extends Error {
  readonly _tag = "ConfigError";
  readonly fixIn: FixIn;
  constructor(message: string, fixIn: FixIn) {
    super(message.replace(/\s*[\r\n]+\s*/g, " "));
    this.fixIn = fixIn;
  }
}

export const userFile = () => join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "cirak", "config.toml");
export const repoFile = (root: string) => join(root, ".cirak.toml");

const decodeFile = Schema.decodeUnknownResult(File);

/** Reads only `[cirak] minimum`, past any key this çırak does not know. None: not set, or not valid, which `decodeFile` refuses. */
const decodeMinimum = Schema.decodeUnknownOption(Schema.Struct({ cirak: Cirak }));

const refuseOlder = (parsed: unknown): void => {
  const minimum = Option.getOrUndefined(decodeMinimum(parsed))?.cirak.minimum;
  if (minimum !== undefined && minimum > CIRAK_VERSION)
    throw new ConfigError(
      `needs çırak version ${minimum} or newer, and this one is ${CIRAK_VERSION}. Update it: run \`git pull\` and \`pnpm install\` in your çırak folder, then try again.`,
      "cirak",
    );
};

/**
 * Every key of an account as it could be written, for the errors. With no provider, the lines are for claude.
 * Some names are T3 ids already, so `t3` takes them as they are: a prefix would make an id T3 does not have.
 * `cursor` is one too, unless the account says it is a claude login.
 */
const accountLines = (name: string, provider: Provider | null): Readonly<Record<AccountKey, string>> => {
  const program = provider ?? "claude";
  const isT3Id = /^(claudeAgent$|claudeAgent_|codex_)/.test(name) || (name === "cursor" && provider !== "claude");
  return {
    provider: `provider = "${program}"`,
    t3: `t3 = "${isT3Id ? name : `${program === "claude" ? "claudeAgent" : program}_${name}`}"`,
    config_dir: `config_dir = "~/.${program}-${name}"`,
  };
};

const modelExample = (step: AgentStep, key: "model" | "backup") => `Example: ${key} = "${defaults.agents[step][key]}"`;

/** `[fix] rounds`, `[agents.build] model`, `[checks] run[0].name`: a key as a person finds it in the file. */
const keyText = (path: ReadonlyArray<PropertyKey>): string => {
  const table = path.slice(0, path[0] === "agents" || path[0] === "accounts" ? 2 : 1);
  const rest = path.slice(table.length).map((part) => (typeof part === "number" ? `[${part}]` : `.${String(part)}`)).join("");
  return `[${table.map(String).join(".")}]${rest === "" ? "" : ` ${rest.slice(1)}`}`;
};

/** An example that fits at this path; empty where only models and accounts have one. */
const exampleAt = (path: ReadonlyArray<PropertyKey>): string => {
  const [table, name, key] = path.map(String);
  if (table === "agents" && (key === "model" || key === "backup")) return `. ${modelExample(name as AgentStep, key)}`;
  if (table !== "accounts") return "";
  const lines = accountLines("second", "claude");
  const fits = key !== undefined && Object.hasOwn(lines, key) ? lines[key as AccountKey] : Object.values(lines).join(", ");
  return `. Example: [accounts.second] with ${fits}`;
};

const issuesOf = SchemaIssue.makeFormatterStandardSchemaV1({
  leafHook: (issue) => (issue._tag === "UnexpectedKey" ? "is not a key çırak knows" : SchemaIssue.defaultLeafHook(issue)),
});

/** The first thing that does not fit: its key, what is wrong, and for a model or an account an example. */
const misfit = (issue: SchemaIssue.Issue): string => {
  const [first] = issuesOf(issue).issues;
  const path = (first?.path ?? []).map((part) => (typeof part === "object" ? part.key : part));
  return `${path.length === 0 ? "" : `${keyText(path)}: `}${first?.message ?? "does not fit"}${exampleAt(path)}`;
};

const refuseShared = (parsed: Readonly<Record<string, unknown>>): void => {
  if (parsed.accounts === undefined) return;
  const [name] = Object.keys(parsed.accounts ?? {});
  throw new ConfigError(
    `[accounts${name === undefined ? "" : `.${name}`}] does not belong in a repo's file, since logins differ per machine. Move it to your own: ${userFile()}`,
    "repo",
  );
};

/** What the shape alone cannot say about the accounts. */
const refuseAccounts = (accounts: NonNullable<File["accounts"]>): void => {
  for (const [name, account] of Object.entries(accounts)) {
    if ((PROVIDERS as ReadonlyArray<string>).includes(name))
      throw new ConfigError(`[accounts.${name}]: \`${name}\` always means the login you already have. Pick another name. Example: [accounts.second]`, "user");
    if (!/^[a-zA-Z0-9_-]+$/.test(name))
      throw new ConfigError(`[accounts.${JSON.stringify(name)}]: a name holds only letters, digits, - and _. Example: [accounts.second]`, "user");
    if (account.config_dir !== undefined && account.provider === undefined)
      throw new ConfigError(
        `[accounts.${name}] config_dir needs a provider beside it, "claude" or "codex". Example: ${accountLines(name, "claude").provider}`,
        "user",
      );
  }
};

const decodeText = (text: string, label: string, whose: Whose): File => {
  try {
    const parsed = parse(text);
    // Before the strict decode: a repo that needs a newer çırak may also use keys only that one knows.
    refuseOlder(parsed);
    if (whose === "repo") refuseShared(parsed);
    const file = decodeFile(parsed, strict);
    if (Result.isFailure(file)) throw new ConfigError(misfit(file.failure.issue), whose);
    refuseAccounts(file.success.accounts ?? {});
    return file.success;
  } catch (error) {
    // A TOML error's first line says what is wrong; the rest draws the place over several lines.
    if (error instanceof TomlError)
      throw new ConfigError(`${label}: ${error.message.split("\n")[0]} (line ${error.line}, column ${error.column})`, whose);
    throw new ConfigError(`${label}: ${error instanceof Error ? error.message : String(error)}`, error instanceof ConfigError ? error.fixIn : whose);
  }
};

/** The text of a file that is there. One that cannot be read (no permission, a folder at its path) is a settings error. */
const readText = (path: string, whose: Whose): string => {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigError(`${path}: ${error instanceof Error ? error.message : String(error)}`, whose);
  }
};

const readFile = (path: string, whose: Whose): File | null =>
  existsSync(path) ? decodeText(readText(path, whose), path, whose) : null;

const accountsOf = (file: File | null): Accounts =>
  Object.fromEntries(
    Object.entries(file?.accounts ?? {}).map(([name, { provider, t3, config_dir }]) => [
      name,
      {
        provider: provider ?? null,
        t3: t3 ?? null,
        configDir: config_dir === undefined ? null : config_dir.startsWith("~/") ? join(homedir(), config_dir.slice(2)) : config_dir,
      },
    ]),
  );

/** What each step runs on: T3 starts these three, and the rest are lean runs of the account's own program. */
const needsOf = (step: AgentStep): ReadonlyArray<AccountKey> =>
  step === "operator" || step === "build" || step === "fix" ? ["t3"] : ["provider", "config_dir"];

/** Refuses a model in force that its step cannot run on. `files`: the ones that set models, the winning one first. */
const refuseModels = (
  { agents, accounts }: Config,
  files: ReadonlyArray<{ readonly file: File | null; readonly path: string; readonly whose: Whose }>,
): void => {
  for (const step of AGENT_STEPS)
    for (const key of ["model", "backup"] as const) {
      const from = files.find(({ file }) => file?.agents?.[step]?.[key] !== undefined);
      const id = agents[step][key];
      const name = providerOf(id);
      // çırak's own defaults name no account.
      if (from === undefined || (PROVIDERS as ReadonlyArray<string>).includes(name)) continue;
      const at = `${from.path}: [agents.${step}] ${key} "${id}"`;
      const account = accountOf(id, accounts);
      if (account === null)
        throw new ConfigError(
          `${at} names no account. Use claude:<model>, codex:<model>, or add [accounts.${name}] to ${userFile()}. ${modelExample(step, key)}`,
          from.whose === "repo" ? "account" : "user",
        );
      const has: Readonly<Record<AccountKey, string | null>> = { provider: account.provider, t3: account.t3, config_dir: account.configDir };
      const missing = needsOf(step).filter((need) => has[need] === null);
      if (missing.length > 0) {
        const lines = accountLines(name, account.provider);
        throw new ConfigError(
          `${at} needs ${missing.join(" and ")} on its account. Add to [accounts.${name}] in ${userFile()}, for example: ${missing.map((need) => lines[need]).join(", ")}`,
          "user",
        );
      }
    }
};

/** Lays one file's `[agents.*]` over the models: each key it sets wins. */
const layerAgents = (agents: Config["agents"], file: File | null): Config["agents"] =>
  Object.fromEntries(AGENT_STEPS.map((step) => [step, { ...agents[step], ...file?.agents?.[step] }])) as Config["agents"];

/** Lays one file over a config: each key it sets wins. `settings` below decides the order of the files. */
export const layer = (config: Config, file: File, path: string): Config => ({
  accounts: config.accounts,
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
 * more on top. A repo's models are only a fallback; every other setting it shares wins. `checks.github` is the repo's alone,
 * and `[accounts.*]` the user's. The models are checked last, so one that another file overrides cannot stop anyone.
 */
const settings = (repo: File | null, path: string): Config => {
  const user = readFile(userFile(), "user");
  const base: Config =
    user === null ? defaults : { ...layer(defaults, user, userFile()), accounts: accountsOf(user), github: null };
  const shared = repo === null ? base : layer(base, repo, path);
  const config: Config = { ...shared, agents: layerAgents(shared.agents, user) };
  refuseModels(config, [{ file: user, path: userFile(), whose: "user" }, { file: repo, path, whose: "repo" }]);
  return config;
};

/** The settings for a checkout on disk: its `.cirak.toml` as it is now over the user file, but the user file's models first. */
export const load = (root: string): Config => settings(readFile(repoFile(root), "repo"), repoFile(root));

/** The settings a lane runs on: as `load`, with `.cirak.toml` as committed on the default branch. */
export const loadCommitted = (text: string | null, label: string): Config =>
  settings(text === null ? null : decodeText(text, label, "repo"), label);

export const rulesOf = (config: Config): Rules => ({
  rounds: config.rounds,
  askBeforeShip: config.ship.ask,
  testsFirst: config.tests.run !== null,
  mutation: config.tests.run !== null && config.mutation.on,
});
