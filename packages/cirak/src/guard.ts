// The builder guard: what a Claude agent step may do while it works in its
// copy. Tea's builder check (`builderCheck`, stages/build/check.ts, over
// fabrika's shared `refusal`), for çırak's children:
//
//   - reads (Read, Grep, Glob) and writes (Write, Edit, NotebookEdit, and
//     Codex's apply_patch) stay in
//     the copy and the temp folders; a link is followed, so one the agent
//     made in the copy cannot lead out of it;
//   - no command talks to GitHub or the network by name: code pushes, opens
//     and merges, the agent never does;
//   - no command runs `cirak operator` or `cirak share`: only the owner starts
//     an operator, takes an issue back with it, or shares a lane's work;
//   - no command writes outside the copy by its shape (a redirect, tee, rm,
//     mv, cp), makes another working copy, or asks to leave a sandbox.
//
// Which sessions are guarded: `cirak workspace` marks the session that asked
// for a copy (`guard`), by the id the agent hands every command it runs
// (Claude Code's CLAUDE_CODE_SESSION_ID, Codex's CODEX_THREAD_ID), the same
// id its hook is given. From then on each tool call of that session is
// checked (./guard-hook.ts, set as a PreToolUse hook in both agents' own
// settings); a session never marked is never touched.
//
// A guard, not a wall: Bash can still reach what a command names in ways no
// pattern sees. Review reads what reached the lane. Node built-ins only: the
// hook loads this once per tool call.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { home, workRoot } from "./home.ts";
import { type Ran, ranBy } from "./shell.ts";

// ---------------------------------------------------------------- which sessions

const marks = () => join(home(), "guarded");

/** A session id as Claude Code makes them. Anything else names no file here. */
const SESSION = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Who runs this command, as one text: every agent session id in `env`, taken together. A Codex child started under a
 * Claude session may inherit that session's id, so one id alone can name two children. `null` when there is no id, or
 * one that is no session id: such a caller cannot be told apart from another.
 */
export const callerOf = (env: NodeJS.ProcessEnv): string | null => {
  const ids = ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"].flatMap((name) => (env[name] ? [{ name, id: env[name] }] : []));
  if (ids.length === 0 || !ids.every(({ id }) => SESSION.test(id))) return null;
  return ids.map(({ name, id }) => `${name}=${id}`).join(" ");
};

/** Marks `session` as working in `copy`: each of its tool calls is checked from now on. */
export const guard = (session: string, copy: string): void => {
  if (!SESSION.test(session)) return;
  mkdirSync(marks(), { recursive: true });
  writeFileSync(join(marks(), session), copy);
};

/** The copy a session works in, or `null` for a session never marked. */
export const guardedCopy = (session: string): string | null => {
  if (!SESSION.test(session)) return null;
  try {
    return readFileSync(join(marks(), session), "utf8").trim();
  } catch {
    return null;
  }
};

/** Drops the marks of copies that are gone. Run when a lane's copies are swept. */
export const unguardGone = (): void => {
  if (!existsSync(marks())) return;
  for (const session of readdirSync(marks())) {
    if (!existsSync(guardedCopy(session) ?? "")) rmSync(join(marks(), session), { force: true });
  }
};

// ---------------------------------------------------------------- whose step

/**
 * The newest copy made for the same step as `copy`, when that is not `copy`: the step was handed to a newer child,
 * and this one must stop (tea holds one builder per copy with a lock; here the operator starts a new child only once
 * the last one ended, and one session keeps its copy however often it asks. So only a new child makes a newer copy,
 * and the newest one owns the step). Copies are named `<repo>-<issue>-<step>-<n>`, n from 1
 * (`workspace`, ./local.ts). `null` for the newest copy, or a folder that is no copy.
 */
export const newerCopy = (copy: string): string | null => {
  const name = /^(.+-)(\d+)$/.exec(basename(copy));
  if (name === null || resolve(dirname(copy)) !== resolve(workRoot())) return null;
  const [, stem, n] = name as unknown as [string, string, string];
  let newest: { n: number; name: string } | null = null;
  for (const other of readdirSync(dirname(copy))) {
    const rest = other.startsWith(stem) ? other.slice(stem.length) : "";
    if (!/^\d+$/.test(rest) || Number(rest) <= Number(n)) continue;
    if (newest === null || Number(rest) > newest.n) newest = { n: Number(rest), name: other };
  }
  return newest === null ? null : join(dirname(copy), newest.name);
};

/** What a child is told once its step went to a newer one. */
export const handedOn = (newer: string) =>
  `This step was handed to a newer child, in ${newer}. Stop now: do nothing more, and end your turn.`;

// ---------------------------------------------------------------- paths

/** Is `path` the folder, or under it? By the first part, not by its text: a child named `..y` is inside. */
const inside = (folder: string, path: string) => {
  const rel = relative(folder, path);
  return rel.split(sep)[0] !== ".." && !isAbsolute(rel);
};

/** A path with its links followed, as far as it is there: `/copy/out/x` where `out` links elsewhere is that elsewhere's `x`. */
const realOf = (path: string): string => {
  const parent = dirname(path);
  try {
    return realpathSync(path);
  } catch {
    return parent === path ? path : join(realOf(parent), basename(path));
  }
};

/** The temp folders, as named and as they really are: on macOS `/tmp` is a link. */
export const temps = (): readonly string[] => [...new Set(["/tmp", tmpdir()].flatMap((p) => [p, realOf(p)]))];

/** The part of a glob before its first wildcard, as a folder: `/a/b/*.ts` is `/a/b`. */
const fixedPart = (pattern: string): string => {
  const wild = pattern.search(/[*?[{]/);
  return wild === -1 ? pattern : dirname(`${pattern.slice(0, wild)}x`);
};

// ---------------------------------------------------------------- commands

/** Commands that talk to GitHub or the network. Refused by name (tea's TALKS). */
const TALKS =
  /(^|[\s;&|(`])(gh|curl|wget|ssh|scp|nc|npm\s+publish|pnpm\s+publish|git\s+(push|remote|fetch|pull|clone|config|credential))\b/;

const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);

/** Programs that run the command they are given. */
const RUNNERS = new Set(["kalfa", "npx", "pnpm", "npm", "yarn", "bunx", "node", "env", "exec", "command", "nohup", "time", "timeout", "nice", "sudo", "xargs"]);

/** Words that may stand before a command: shell keywords, and `NAME=value`. */
const BEFORE = /^([{!]|if|then|elif|else|while|until|do|[A-Za-z_]\w*=.*)$/s;

/** Is `word` the cirak program: by name, by path, or this repo's own `cirak/src/bin.ts`? */
const isCirak = (word: string) => basename(word) === "cirak" || /(^|\/)src\/bin\.ts$/.test(word);

/** The cirak commands only the owner runs, and what an agent is told when it runs one. */
const OWNERS = {
  operator: "Only the owner starts an operator or takes an issue back.",
  share: "Only the owner shares a lane's work: that puts unreviewed commits on GitHub.",
} as const;
type Owners = keyof typeof OWNERS;
const isOwners = (word: string | undefined): word is Owners => word !== undefined && Object.hasOwn(OWNERS, word);

/** The first answer of `ask` over `items` that is not null, or null. */
const firstOf = <A>(items: readonly A[], ask: (item: A, i: number) => Owners | null): Owners | null => {
  for (const [i, item] of items.entries()) {
    const got = ask(item, i);
    if (got !== null) return got;
  }
  return null;
};

/** Which of the owner's commands these words, from the first on, run, or null. `input`: the here-documents they read. */
const ownersIn = (words: readonly string[], input: readonly string[]): Owners | null => {
  const [program = "", ...rest] = words;
  if (isCirak(program)) {
    const command = rest.find((w, i) => !w.startsWith("-") && rest[i - 1] !== "--log-level");
    return isOwners(command) ? command : null;
  }
  if (program === "eval") return ownersCommand(rest.join(" "));
  if (!SHELLS.has(basename(program))) return null;
  const flag = rest.findIndex((w) => /^-[a-z]*c[a-z]*$/.test(w));
  const script = flag === -1 ? undefined : rest.slice(flag + 1).find((w) => !w.startsWith("-"));
  return firstOf([...input, ...(script === undefined ? [] : [script])], ownersCommand);
};

/** Which of the owner's commands `line` runs, or null. One that only names it, as a search or a commit message, does not. */
const ownersCommand = (line: string): Owners | null =>
  firstOf(ranBy(line), ({ words, input }: Ran) => {
    const from = words.findIndex((w) => !BEFORE.test(w));
    if (from === -1) return null;
    const run = words.slice(from);
    return RUNNERS.has(basename(run[0]!)) ? firstOf(run, (_, i) => ownersIn(run.slice(i), input)) : ownersIn(run, input);
  });

/** A command line cut into the commands it chains, each as its words. Quotes are not parsed: a quoted word keeps its quotes. */
const commands = (line: string): string[][] =>
  line
    .split(/&&|\|\||[;|\n]/)
    .map((part) => part.trim().split(/\s+/).filter((w) => w !== ""))
    .filter((words) => words.length > 0);

const bare = (word: string) => word.replace(/^["']|["']$/g, "");

/** The absolute paths a command writes by its shape: a redirect's target, or what `tee`, `rm`, `mv` and `cp` name. */
const writtenPaths = (words: readonly string[]): string[] => {
  const path = (word: string) => bare(word.replace(/[)\]};`]+$/, ""));
  const out: string[] = [];
  words.forEach((raw, i) => {
    const redirect = /^\d?>>?(.*)$/.exec(raw);
    if (redirect === null) return;
    const target = path(redirect[1] !== "" ? (redirect[1] as string) : (words[i + 1] ?? ""));
    if (isAbsolute(target)) out.push(target);
  });
  if (["tee", "rm", "mv", "cp"].includes(words[0] ?? "")) {
    for (const raw of words.slice(1)) if (isAbsolute(path(raw))) out.push(path(raw));
  }
  return out.filter((p) => !p.startsWith("/dev/"));
};

// ---------------------------------------------------------------- the check

/** The files a Codex patch adds, deletes, updates or moves to. */
export const patchedPaths = (patch: string): string[] =>
  [...patch.matchAll(/^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/gm)].map((m) => (m[1] as string).trim());

const READS = new Set(["Read", "Grep", "Glob"]);
const WRITES = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

/**
 * Why one tool call of an agent working in `copy` may not run, as a sentence it can act on, or `null`. A relative
 * path is read from `cwd`, where the agent's tool reads it, which need not be the copy. Pure but for following links.
 */
export const refusal = (
  copy: string,
  cwd: string,
  temp: readonly string[],
  tool: string,
  input: Readonly<Record<string, unknown>>,
): string | null => {
  const homes = [copy, realOf(copy), ...temp];
  /** The first of `paths` that is, or leads, outside the copy and the temp folders. */
  const outside = (paths: readonly string[]) =>
    paths.flatMap((p) => [p, realOf(p)]).find((p) => !homes.some((h) => inside(h, p)));

  if (READS.has(tool)) {
    const pattern = tool === "Glob" ? text(input.pattern) : null;
    // A Glob's pattern can leave the folder on its own: `~/x`, or `..` after a `**` that matched nothing.
    if (pattern !== null && (pattern.startsWith("~") || pattern.split(/[\\/]/).includes("..")))
      return `The pattern ${pattern} leaves your copy. Glob only inside ${copy}, without ".." or "~".`;
    const asked = [text(input.file_path), text(input.path), pattern !== null && isAbsolute(pattern) ? fixedPart(pattern) : null];
    const out = outside(asked.flatMap((p) => (p === null ? [] : [resolve(cwd, p)])));
    return out === undefined ? null : `${out} is outside your copy. Read only inside ${copy}.`;
  }

  if (WRITES.has(tool)) {
    const raw = text(input.file_path) ?? text(input.notebook_path);
    if (raw === null) return null;
    return outside([resolve(cwd, raw)]) === undefined
      ? null
      : `${raw} is outside your copy. Write only inside ${copy}, or a report file in the temp folder.`;
  }

  if (tool === "apply_patch") {
    const out = outside(patchedPaths(text(input.command) ?? "").map((p) => resolve(cwd, p)));
    return out === undefined ? null : `${out} is outside your copy. Patch only files inside ${copy}.`;
  }

  if (tool !== "Bash") return null;
  if (input.dangerouslyDisableSandbox === true) return "Every command runs in the sandbox here. Run it without asking to leave it.";
  const command = text(input.command) ?? "";
  const owners = ownersCommand(command);
  if (owners !== null)
    return `${OWNERS[owners]} Stop here: do not run \`cirak ${owners}\` in any form, leave it to the owner, and end your turn.`;
  if (TALKS.test(command))
    return "This step has no network and no account. Do not call GitHub, push, fetch or reach the network: code saves your commits, pushes and opens the PR after you, from your report.";

  for (const words of commands(command)) {
    if (words[0] === "git" && words.includes("worktree") && words.includes("add"))
      return `Do not make another working copy. You are already in one made for this step: ${copy}. Work here.`;
    const out = outside(writtenPaths(words));
    if (out !== undefined) return `${out} is outside your copy. Write only inside ${copy}.`;
  }
  return null;
};
