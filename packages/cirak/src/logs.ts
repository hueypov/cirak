/**
 * What the T3 children of a lane spent, read back from Claude Code's session logs: T3 runs each child as a Claude Code
 * session in the project's folder, and Claude Code keeps every session as `~/.claude/projects/<folder>/<id>.jsonl`,
 * with each model call's token use. A child is known by its first prompt: the brief, which names the issue's URL and
 * its step. A fix sent into the builder's chat is counted with the build.
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Tokens, usdOf } from "./price.ts";
import type { Spend } from "./store.ts";

/** Claude Code's log folder for a project folder: every character that is not a letter or digit becomes `-`. */
export const logDirOf = (root: string, home = join(homedir(), ".claude")) => join(home, "projects", root.replace(/[^a-zA-Z0-9]/g, "-"));

const STEPS = [
  ["Step: BUILD.", "Build"],
  ["Step: FIX,", "Fix"],
] as const;

type Line = {
  readonly type?: string;
  readonly message?: { readonly id?: string; readonly model?: string; readonly content?: unknown; readonly usage?: Usage };
};
type Usage = {
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly cache_read_input_tokens?: number;
  readonly cache_creation_input_tokens?: number;
  readonly cache_creation?: { readonly ephemeral_5m_input_tokens?: number; readonly ephemeral_1h_input_tokens?: number };
};

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((c) => (c && typeof c === "object" && "text" in c ? String(c.text) : "")).join(" ")
      : "";

/** One session log's spend, if its first prompt is a brief for `url`. Pure over the log's text. */
export const spendOfLog = (text: string, url: string, session: string): Spend | null => {
  const lines: Array<Line> = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    try {
      lines.push(JSON.parse(raw));
    } catch {
      // a line cut short while the session was writing: skip it
    }
  }
  const first = lines.find((l) => l.type === "user");
  const prompt = textOf(first?.message?.content);
  // The URL must end there: the lane for issue 3 is not the lane for issue 30.
  const at = prompt.indexOf(`çırak's lane for ${url}`);
  if (at < 0 || /[0-9]/.test(prompt.charAt(at + `çırak's lane for ${url}`.length))) return null;
  const step = STEPS.find(([marker]) => prompt.includes(marker))?.[1];
  if (step === undefined) return null;

  // A model call is logged once per content block, each with the same usage: count each call once.
  const calls = new Map<string, { model: string; usage: Usage }>();
  for (const l of lines) {
    if (l.type === "assistant" && l.message?.usage && l.message.id) calls.set(l.message.id, { model: l.message.model ?? "", usage: l.message.usage });
  }
  const sum: { -readonly [K in keyof Tokens]: number } = { input: 0, output: 0, write5m: 0, write1h: 0, read: 0 };
  const models = new Set<string>();
  for (const { model, usage: u } of calls.values()) {
    if (model && !model.startsWith("<")) models.add(model);
    const write = u.cache_creation_input_tokens ?? 0;
    const w1h = u.cache_creation?.ephemeral_1h_input_tokens ?? (u.cache_creation ? 0 : write);
    sum.input += u.input_tokens ?? 0;
    sum.output += u.output_tokens ?? 0;
    sum.write1h += w1h;
    sum.write5m += write - w1h;
    sum.read += u.cache_read_input_tokens ?? 0;
  }
  const model = models.size === 1 ? [...models][0]! : [...models].join("+");
  return {
    step,
    model,
    session,
    usd: models.size === 1 ? usdOf(model, sum) : null,
    input: sum.input,
    cacheWrite: sum.write5m + sum.write1h,
    cacheRead: sum.read,
    output: sum.output,
  };
};

/** Does the file's first 256 KB hold `text`: a cheap look before reading a whole log. */
const startsWith = (path: string, text: string): boolean => {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(256 * 1024);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString("utf8").includes(text);
  } finally {
    closeSync(fd);
  }
};

/** Every T3 child of the lane for `url` that ran in `root`, with its spend. */
export const childSpends = (root: string, url: string, home?: string): ReadonlyArray<Spend> => {
  const dir = logDirOf(root, home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .filter((name) => startsWith(join(dir, name), `çırak's lane for ${url}`))
    .flatMap((name) => {
      const spend = spendOfLog(readFileSync(join(dir, name), "utf8"), url, name.slice(0, -".jsonl".length));
      return spend === null ? [] : [spend];
    });
};
