/**
 * A lean run: one model session started by code, with only the tools its step needs and nothing else loaded (no
 * plugins, skills, MCP servers or settings), answering one JSON form. It starts at ~7K tokens where a T3 child starts
 * at ~42K. It runs on the owner's own Claude login (`claude -p`) or Codex login (`codex exec`), so it needs no API key.
 * A named account is a second such login, in a folder of its own.
 *
 * The form is the run's only answer: code checks it and keeps the event, so the agent never records anything itself.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Context, Effect, Layer, Schema } from "effect";
import type { Account, Effort } from "./config.ts";

export type Usage = {
  readonly input: number;
  readonly cacheWrite: number;
  readonly cacheRead: number;
  readonly output: number;
};

export type LeanAsk = {
  readonly cwd: string;
  /** `provider:model`, as in the config. */
  readonly model: string;
  /** The named account this run uses; left out or null for `claude:` and `codex:`. */
  readonly account?: Account | null;
  readonly effort: Effort | null;
  readonly budget: number | null;
  readonly tools: ReadonlyArray<string>;
  readonly prompt: string;
  /** JSON Schema of the form the run must answer with. */
  readonly form: object;
  /** Go on in this session, with its context still cached: for asking again after a refused form. */
  readonly resume: string | null;
};

export type LeanDone = {
  readonly session: string;
  readonly form: unknown;
  readonly usage: Usage;
  /** The price at list price, as the runner reports it. For a resumed run that is the whole session's total, not the run's own. */
  readonly usd: number | null;
};

export class LeanError extends Schema.TaggedError<LeanError>()("LeanError", {
  /** `budget`: the run hit its cap. `failed`: it could not run or ended without a form. */
  kind: Schema.Literals(["budget", "failed"]),
  why: Schema.String,
  /** The price reported before it stopped, when that is known. For a resumed run: the session's total, as in `LeanDone`. */
  usd: Schema.NullOr(Schema.Number),
  usage: Schema.NullOr(Schema.Struct({ input: Schema.Number, cacheWrite: Schema.Number, cacheRead: Schema.Number, output: Schema.Number })),
}) {
  override get message() {
    return this.why;
  }
}

export class Lean extends Context.Service<
  Lean,
  { readonly run: (ask: LeanAsk) => Effect.Effect<LeanDone, LeanError> }
>()("cirak/Lean") {}

/** The tools a step that only reads gets. */
export const READ_TOOLS = ["Read", "Grep", "Glob"] as const;

const NOTHING_ELSE = [
  "--setting-sources",
  "",
  "--strict-mcp-config",
  "--mcp-config",
  '{"mcpServers":{}}',
  "--disable-slash-commands",
];

/** The `claude -p` arguments of one ask, whose prompt goes in on stdin: Windows caps a command line at 32,767 characters. Pure. */
export const claudeArgs = (ask: LeanAsk, model: string): ReadonlyArray<string> => [
  "-p",
  "--model",
  model,
  ...(ask.effort === null ? [] : ["--effort", ask.effort]),
  "--tools",
  ask.tools.join(","),
  "--allowed-tools",
  ask.tools.join(","),
  ...NOTHING_ELSE,
  "--json-schema",
  JSON.stringify(ask.form),
  ...(ask.budget === null ? [] : ["--max-budget-usd", String(ask.budget)]),
  ...(ask.resume === null ? [] : ["--resume", ask.resume]),
  "--output-format",
  "json",
];

const Result = Schema.Struct({
  subtype: Schema.String,
  is_error: Schema.Boolean,
  session_id: Schema.String,
  total_cost_usd: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  structured_output: Schema.optionalKey(Schema.Unknown),
  result: Schema.optionalKey(Schema.Unknown),
  usage: Schema.optionalKey(
    Schema.Struct({
      input_tokens: Schema.optionalKey(Schema.Number),
      cache_creation_input_tokens: Schema.optionalKey(Schema.Number),
      cache_read_input_tokens: Schema.optionalKey(Schema.Number),
      output_tokens: Schema.optionalKey(Schema.Number),
    }),
  ),
});
const decodeResult = Schema.decodeUnknownSync(Result);

/** What `claude -p --output-format json` printed, as a run's outcome. Pure. */
export const outcomeOf = (stdout: string): LeanDone | LeanError => {
  let result: typeof Result.Type;
  try {
    result = decodeResult(JSON.parse(stdout));
  } catch {
    return new LeanError({ kind: "failed", why: `claude printed no result: ${stdout.trim().slice(-300) || "(nothing)"}`, usd: null, usage: null });
  }
  const u = result.usage ?? {};
  const usage: Usage = {
    input: u.input_tokens ?? 0,
    cacheWrite: u.cache_creation_input_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? 0,
    output: u.output_tokens ?? 0,
  };
  const usd = result.total_cost_usd ?? null;
  if (result.subtype === "error_max_budget_usd")
    return new LeanError({ kind: "budget", why: "the run hit its budget", usd, usage });
  if (result.is_error || result.subtype !== "success" || result.structured_output === undefined)
    return new LeanError({ kind: "failed", why: `the run ended without a form (${result.subtype}): ${String(result.result ?? "").slice(0, 300)}`, usd, usage });
  return { session: result.session_id, form: result.structured_output, usage, usd };
};

/** A form as Codex takes it: every key required, and a key the form leaves optional may be null instead. Pure. */
export const strictForm = (form: unknown): unknown => {
  if (Array.isArray(form)) return form.map(strictForm);
  if (form === null || typeof form !== "object") return form;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(form)) out[k] = k === "properties" ? v : strictForm(v);
  const props = (form as { properties?: Record<string, unknown> }).properties;
  if (props === undefined) return out;
  const required = new Set((form as { required?: ReadonlyArray<string> }).required ?? []);
  out.properties = Object.fromEntries(
    Object.entries(props).map(([k, v]) => [k, required.has(k) ? strictForm(v) : { anyOf: [strictForm(v), { type: "null" }] }]),
  );
  out.required = Object.keys(props);
  out.additionalProperties = false;
  return out;
};

/** An answer to {@link strictForm}`(form)` as an answer to `form`: an optional key Codex gave as null is left out. Pure. */
export const looseAnswer = (form: unknown, value: unknown): unknown => {
  if (form === null || typeof form !== "object" || value === null || typeof value !== "object") return value;
  const f = form as { properties?: Record<string, unknown>; required?: ReadonlyArray<string>; items?: unknown; anyOf?: ReadonlyArray<unknown> };
  if (Array.isArray(value)) return f.items === undefined ? value : value.map((v) => looseAnswer(f.items, v));
  if (f.anyOf !== undefined) {
    const branch = f.anyOf.find((b) => typeof b === "object" && b !== null && (b as { type?: unknown }).type !== "null");
    return branch === undefined ? value : looseAnswer(branch, value);
  }
  if (f.properties === undefined) return value;
  const required = new Set(f.required ?? []);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === null && !required.has(k) && k in f.properties) continue;
    out[k] = k in f.properties ? looseAnswer(f.properties[k], v) : v;
  }
  return out;
};

/**
 * The `codex exec` arguments of one ask, whose prompt goes in on stdin. Codex has no tool list: a lean run on it only
 * reads, in its read-only sandbox, with nothing of the owner's config or rules loaded. It has no dollar cap either.
 * Pure.
 */
export const codexArgs = (ask: LeanAsk, model: string, schemaFile: string): ReadonlyArray<string> => [
  "exec",
  ...(ask.resume === null ? [] : ["resume", ask.resume]),
  "-m",
  model,
  ...(ask.effort === null ? [] : ["-c", `model_reasoning_effort="${ask.effort}"`]),
  "-c",
  'sandbox_mode="read-only"',
  "-c",
  'approval_policy="never"',
  "--ignore-user-config",
  "--ignore-rules",
  "--skip-git-repo-check",
  "--output-schema",
  schemaFile,
  "--json",
  "-",
];

const CodexEvent = Schema.Struct({
  type: Schema.String,
  thread_id: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
  item: Schema.optionalKey(Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) })),
  usage: Schema.optionalKey(
    Schema.Struct({
      input_tokens: Schema.optionalKey(Schema.Number),
      cached_input_tokens: Schema.optionalKey(Schema.Number),
      cache_write_input_tokens: Schema.optionalKey(Schema.Number),
      output_tokens: Schema.optionalKey(Schema.Number),
    }),
  ),
});
const decodeCodexEvent = Schema.decodeUnknownOption(CodexEvent);

/** What `codex exec --json` printed, as a run's outcome; `form` is the ask's own, to read the answer back against. Pure. */
export const codexOutcomeOf = (stdout: string, form: unknown, resumed: string | null): LeanDone | LeanError => {
  const events = stdout
    .split("\n")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as unknown];
      } catch {
        return [];
      }
    })
    .flatMap((e) => decodeCodexEvent(e).pipe((o) => (o._tag === "Some" ? [o.value] : [])));
  const session = events.find((e) => e.type === "thread.started")?.thread_id ?? resumed;
  const usage = events
    .filter((e) => e.type === "turn.completed")
    .reduce<Usage>(
      (sum, e) => {
        const u = e.usage ?? {};
        const cached = u.cached_input_tokens ?? 0;
        return {
          input: sum.input + Math.max(0, (u.input_tokens ?? 0) - cached),
          cacheWrite: sum.cacheWrite + (u.cache_write_input_tokens ?? 0),
          cacheRead: sum.cacheRead + cached,
          output: sum.output + (u.output_tokens ?? 0),
        };
      },
      { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 },
    );
  const failed = events.find((e) => e.type === "turn.failed" || e.type === "error");
  if (failed !== undefined)
    return new LeanError({ kind: "failed", why: `codex failed: ${(failed.error?.message ?? failed.message ?? "").slice(0, 300)}`, usd: null, usage });
  const said = events.filter((e) => e.type === "item.completed" && e.item?.type === "agent_message").at(-1)?.item?.text;
  if (session === null || said === undefined)
    return new LeanError({ kind: "failed", why: `codex printed no answer: ${stdout.trim().slice(-300) || "(nothing)"}`, usd: null, usage });
  try {
    return { session, form: looseAnswer(form, JSON.parse(said)), usage, usd: null };
  } catch {
    return new LeanError({ kind: "failed", why: `codex's answer is not JSON: ${said.slice(0, 300)}`, usd: null, usage });
  }
};

const providerOf = (id: string) => ({ provider: id.slice(0, id.indexOf(":")), model: id.slice(id.indexOf(":") + 1) });

const RUN = { maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60 * 1000 };

/** Where each program keeps its login. */
const LOGIN_FOLDER = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME" } as const;

/** Each of these overrides the login in the folder, so a run on a named account must not see them. */
const LOGIN_VARIABLES = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY"];

/** çırak's own environment, with the login swapped for the one in this folder. */
const envOn = (provider: keyof typeof LOGIN_FOLDER, folder: string): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !LOGIN_VARIABLES.includes(name))),
  [LOGIN_FOLDER[provider]]: folder,
});

const onClaude = (ask: LeanAsk, model: string, env: NodeJS.ProcessEnv) =>
  Effect.callback<LeanDone, LeanError>((resume) => {
    const child = execFile("claude", [...claudeArgs(ask, model)], { cwd: ask.cwd, ...RUN, env }, (error, stdout) => {
      const outcome = outcomeOf(stdout);
      if (outcome instanceof LeanError && error && !stdout.trim())
        return resume(Effect.fail(new LeanError({ kind: "failed", why: `claude could not run: ${error.message}`, usd: null, usage: null })));
      resume(outcome instanceof LeanError ? Effect.fail(outcome) : Effect.succeed(outcome));
    });
    // A program that ends before it reads the prompt is told by its exit, not by this pipe.
    child.stdin?.on("error", () => {});
    child.stdin?.end(ask.prompt);
    return Effect.sync(() => child.kill());
  });

/**
 * How to start `codex`. npm puts only a `.cmd` shim on the Windows PATH, which Node cannot start without a shell, so the
 * script behind the shim runs on this Node instead.
 */
const codexProgram = (env: NodeJS.ProcessEnv): readonly [string, ReadonlyArray<string>] => {
  if (process.platform !== "win32") return ["codex", []];
  const path = Object.entries(env).find(([name]) => name.toLowerCase() === "path")?.[1] ?? "";
  for (const folder of path.split(delimiter)) {
    if (existsSync(join(folder, "codex.exe"))) return [join(folder, "codex.exe"), []];
    const script = join(folder, "node_modules", "@openai", "codex", "bin", "codex.js");
    if (existsSync(join(folder, "codex.cmd")) && existsSync(script)) return [process.execPath, [script]];
  }
  return ["codex", []];
};

const onCodex = (ask: LeanAsk, model: string, env: NodeJS.ProcessEnv) =>
  ask.tools.every((tool) => (READ_TOOLS as ReadonlyArray<string>).includes(tool))
    ? Effect.acquireUseRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "cirak-codex-"))),
        (dir) =>
          Effect.callback<LeanDone, LeanError>((resume) => {
            const schemaFile = join(dir, "form.json");
            writeFileSync(schemaFile, JSON.stringify(strictForm(ask.form)));
            const [program, first] = codexProgram(env);
            const child = execFile(program, [...first, ...codexArgs(ask, model, schemaFile)], { cwd: ask.cwd, ...RUN, env }, (error, stdout) => {
              const outcome = codexOutcomeOf(stdout, ask.form, ask.resume);
              if (outcome instanceof LeanError && error && !stdout.trim())
                return resume(Effect.fail(new LeanError({ kind: "failed", why: `codex could not run: ${error.message}`, usd: null, usage: null })));
              resume(outcome instanceof LeanError ? Effect.fail(outcome) : Effect.succeed(outcome));
            });
            // A program that ends before it reads the prompt is told by its exit, not by this pipe.
            child.stdin?.on("error", () => {});
            child.stdin?.end(ask.prompt);
            return Effect.sync(() => child.kill());
          }),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      )
    : Effect.fail(new LeanError({ kind: "failed", why: `a lean run on codex only reads, and this step needs ${ask.tools.join(", ")}`, usd: null, usage: null }));

/**
 * Runs on this machine's `claude` or `codex`: a named account's in its own login folder, any other in the environment
 * as it is. A run on anything else fails, and the step's backup runs.
 */
export const layer = Layer.succeed(
  Lean,
  Lean.of({
    run: (ask) => {
      const { provider: name, model } = providerOf(ask.model);
      const { provider, configDir } = ask.account ?? { provider: name, configDir: null };
      if ((provider !== "claude" && provider !== "codex") || (ask.account && configDir === null))
        return Effect.fail(
          new LeanError({ kind: "failed", why: `${name} is not claude, codex or an account with a provider and a config_dir`, usd: null, usage: null }),
        );
      const env = configDir === null ? process.env : envOn(provider, configDir);
      return provider === "claude" ? onClaude(ask, model, env) : onCodex(ask, model, env);
    },
  }),
);
