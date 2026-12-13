// The builder guard: what a Claude agent step may do while it works in its
// copy. Tea's builder check (`builderCheck`, stages/build/check.ts, over
// fabrika's shared `refusal`), for çırak's children:
//
//   - reads (Read, Grep, Glob) and writes (Write, Edit, NotebookEdit) stay in
//     the copy and the temp folders; a link is followed, so one the agent
//     made in the copy cannot lead out of it;
//   - no command talks to GitHub or the network by name: code pushes, opens
//     and merges, the agent never does;
//   - no command writes outside the copy by its shape (a redirect, tee, rm,
//     mv, cp), makes another working copy, or asks to leave a sandbox.
//
// Which sessions are guarded: `cirak workspace` marks the session that asked
// for a copy (`guard`), by the id Claude Code hands every command it runs
// (CLAUDE_CODE_SESSION_ID), the same id a hook is given. From then on each
// tool call of that session is checked (./guard-hook.ts); a session never
// marked is never touched. It covers Claude children only: a Codex child
// runs under Codex's own sandbox, which no Claude hook reaches.
//
// A guard, not a wall: Bash can still reach what a command names in ways no
// pattern sees. Review reads what reached the lane. Node built-ins only: the
// hook loads this once per tool call.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { home } from "./home.ts";

// ---------------------------------------------------------------- which sessions

const marks = () => join(home(), "guarded");

/** A session id as Claude Code makes them. Anything else names no file here. */
const SESSION = /^[A-Za-z0-9_-]{1,128}$/;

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

const READS = new Set(["Read", "Grep", "Glob"]);
const WRITES = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

/** Why one tool call of an agent working in `copy` may not run, as a sentence it can act on, or `null`. Pure but for following links. */
export const refusal = (
  copy: string,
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
    const out = outside(asked.flatMap((p) => (p === null ? [] : [resolve(copy, p)])));
    return out === undefined ? null : `${out} is outside your copy. Read only inside ${copy}.`;
  }

  if (WRITES.has(tool)) {
    const raw = text(input.file_path) ?? text(input.notebook_path);
    if (raw === null) return null;
    return outside([resolve(copy, raw)]) === undefined
      ? null
      : `${raw} is outside your copy. Write only inside ${copy}, or a report file in the temp folder.`;
  }

  if (tool !== "Bash") return null;
  if (input.dangerouslyDisableSandbox === true) return "Every command runs in the sandbox here. Run it without asking to leave it.";
  const command = text(input.command) ?? "";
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
