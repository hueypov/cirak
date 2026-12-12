/**
 * çırak's settings: the code's defaults, then the user file (`~/.config/cirak/config.toml`), then the repo's
 * `.cirak.toml`. A later file wins key by key. An unknown key or a value that does not fit is refused with its file and
 * key, so a typo is never quietly ignored.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { parse } from "smol-toml";
import type { Rules } from "./lane.ts";

/** The steps an agent runs, and the operator that relays them. */
export const AGENT_STEPS = ["operator", "triage", "plan", "build", "fix", "review"] as const;
export type AgentStep = (typeof AGENT_STEPS)[number];

/** `provider:model`, as T3 names them: `claude:claude-opus-5-5`, `codex:gpt-6-luna`. */
const ModelId = Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-zA-Z0-9-]+:[^\s:]+$/)));
const Command = Schema.NonEmptyArray(Schema.NonEmptyString);
const strict = { onExcessProperty: "error" } as const;

const Agent = Schema.Struct({ model: Schema.optionalKey(ModelId), backup: Schema.optionalKey(ModelId) });

/** One file's shape: every key optional, none unknown. */
const File = Schema.Struct({
  git: Schema.optionalKey(Schema.Struct({ prefix: Schema.optionalKey(Schema.String) })),
  agents: Schema.optionalKey(
    Schema.Struct(Object.fromEntries(AGENT_STEPS.map((step) => [step, Schema.optionalKey(Agent)])) as {
      [K in AgentStep]: Schema.optionalKey<typeof Agent>;
    }),
  ),
  checks: Schema.optionalKey(
    Schema.Struct({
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
});
type File = typeof File.Type;

export type Model = { readonly model: string; readonly backup: string };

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
  readonly checks: ReadonlyArray<{ readonly name: string; readonly run: ReadonlyArray<string> }>;
  /** Seconds each check may run. */
  readonly within: number;
  readonly ship: { readonly ask: boolean; readonly method: "merge" | "squash" | "rebase" };
  readonly rounds: number;
  /** Where each value came from, for `cirak config`. */
  readonly files: ReadonlyArray<string>;
};

const OPUS = "claude:claude-opus-5-5";
export const defaults: Config = {
  prefix: "",
  agents: {
    operator: { model: "claude:claude-haiku-5-5", backup: OPUS },
    triage: { model: "claude:claude-haiku-5-5", backup: OPUS },
    plan: { model: OPUS, backup: OPUS },
    build: { model: "codex:gpt-6-luna", backup: OPUS },
    fix: { model: "codex:gpt-6-luna", backup: OPUS },
    review: { model: OPUS, backup: OPUS },
  },
  install: [],
  checks: [],
  within: 1200,
  ship: { ask: false, method: "squash" },
  rounds: 3,
  files: [],
};

export class ConfigError extends Error {
  readonly _tag = "ConfigError";
}

export const userFile = () => join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "cirak", "config.toml");
export const repoFile = (root: string) => join(root, ".cirak.toml");

const decodeFile = Schema.decodeUnknownSync(File);

const decodeText = (text: string, label: string): File => {
  try {
    return decodeFile(parse(text), strict);
  } catch (error) {
    throw new ConfigError(`${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
};

export const readFile = (path: string): File | null =>
  existsSync(path) ? decodeText(readFileSync(path, "utf8"), path) : null;

/** Lays one file over a config: each key it sets wins. */
export const layer = (config: Config, file: File, path: string): Config => ({
  prefix: file.git?.prefix ?? config.prefix,
  agents: Object.fromEntries(
    AGENT_STEPS.map((step) => [step, { ...config.agents[step], ...file.agents?.[step] }]),
  ) as Config["agents"],
  install: file.checks?.install ?? config.install,
  checks: file.checks?.run ?? config.checks,
  within: file.checks?.within ?? config.within,
  ship: { ask: file.ship?.ask ?? config.ship.ask, method: file.ship?.method ?? config.ship.method },
  rounds: file.fix?.rounds ?? config.rounds,
  files: [...config.files, path],
});

const withUser = (): Config => {
  const user = readFile(userFile());
  return user === null ? defaults : layer(defaults, user, userFile());
};

/** The settings for a checkout on disk: the user file, then its `.cirak.toml` as it is now. */
export const load = (root: string): Config => {
  const repo = readFile(repoFile(root));
  return repo === null ? withUser() : layer(withUser(), repo, repoFile(root));
};

/** The settings a lane runs on: the user file, then `.cirak.toml` as committed on the default branch. */
export const loadCommitted = (text: string | null, label: string): Config =>
  text === null ? withUser() : layer(withUser(), decodeText(text, label), label);

export const rulesOf = (config: Config): Rules => ({ rounds: config.rounds, askBeforeShip: config.ship.ask });
