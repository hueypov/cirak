/**
 * A lean run: one model session started by code, with only the tools its step needs and nothing else loaded (no
 * plugins, skills, MCP servers or settings), answering one JSON form. It starts at ~7K tokens where a T3 child starts
 * at ~42K. It runs on the owner's own Claude login (`claude -p`), so it needs no API key.
 *
 * The form is the run's only answer: code checks it and keeps the event, so the agent never records anything itself.
 */
import { execFile } from "node:child_process";
import { Context, Effect, Layer, Schema } from "effect";
import type { Effort } from "./config.ts";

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
  /** What the run cost at list price, as the runner reports it. */
  readonly usd: number | null;
};

export class LeanError extends Schema.TaggedError<LeanError>()("LeanError", {
  /** `budget`: the run hit its cap. `failed`: it could not run or ended without a form. */
  kind: Schema.Literals(["budget", "failed"]),
  why: Schema.String,
  /** What it cost before it stopped, when that is known. */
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

/** The `claude -p` arguments of one ask. Pure. */
export const claudeArgs = (ask: LeanAsk, model: string): ReadonlyArray<string> => [
  "-p",
  ask.prompt,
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

const providerOf = (id: string) => ({ provider: id.slice(0, id.indexOf(":")), model: id.slice(id.indexOf(":") + 1) });

/** Runs on this machine's `claude`. Other providers are not built yet: a run on one fails, and the step's backup runs. */
export const layer = Layer.succeed(
  Lean,
  Lean.of({
    run: (ask) => {
      const { provider, model } = providerOf(ask.model);
      if (provider !== "claude")
        return Effect.fail(new LeanError({ kind: "failed", why: `lean runs on ${provider} are not built yet`, usd: null, usage: null }));
      return Effect.callback<LeanDone, LeanError>((resume) => {
        const child = execFile(
          "claude",
          [...claudeArgs(ask, model)],
          { cwd: ask.cwd, maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60 * 1000, env: process.env },
          (error, stdout) => {
            const outcome = outcomeOf(stdout);
            if (outcome instanceof LeanError && error && !stdout.trim())
              return resume(Effect.fail(new LeanError({ kind: "failed", why: `claude could not run: ${error.message}`, usd: null, usage: null })));
            resume(outcome instanceof LeanError ? Effect.fail(outcome) : Effect.succeed(outcome));
          },
        );
        return Effect.sync(() => child.kill());
      });
    },
  }),
);
