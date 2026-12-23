// The processes a child left running in its copy, stopped by code (tea's
// guard, stages/build/guard.ts, stops the builder's whole tree when its run
// ends). Here T3 starts and ends the child, so code cannot hold its tree; it
// stops instead every process that runs in a copy once the copy's work is
// over: a test watcher, a dev server, a command of a child that was handed on.
//
// What runs in a copy: each process whose working folder is in it (lsof), and
// every process under one of those (ps). Never this process or one above it:
// the child's own shell runs `cirak built` in its copy. SIGTERM first, up to
// two seconds to end, then SIGKILL.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

const GRACE_MS = 2_000;

type Row = { readonly pid: number; readonly ppid: number };

/** Whether `path` is `folder` or in it, by whole path parts. Follows no links. Pure. */
export const inside = (folder: string, path: string) => {
  const rel = relative(folder, path);
  return rel.split(sep)[0] !== ".." && !isAbsolute(rel);
};

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** Every process's working folder, from `lsof -d cwd -F pn`: `p<pid>` then `n<path>` lines. Pure. */
export const cwdsOf = (out: string): ReadonlyArray<{ readonly pid: number; readonly cwd: string }> => {
  const found: Array<{ pid: number; cwd: string }> = [];
  let pid: number | null = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== null) found.push({ pid, cwd: line.slice(1) });
  }
  return found;
};

/** One line of `ps -A -o pid=,ppid=`. Pure. */
export const rowsOf = (out: string): ReadonlyArray<Row> =>
  out.split("\n").flatMap((line) => {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    return pid === undefined || ppid === undefined || Number.isNaN(pid) || Number.isNaN(ppid) ? [] : [{ pid, ppid }];
  });

/**
 * Which processes to stop: those whose folder is in one of `copies`, and every process under them, less `self` and
 * every process above it. Pure.
 */
export const strayPids = (
  copies: ReadonlyArray<string>,
  cwds: ReadonlyArray<{ readonly pid: number; readonly cwd: string }>,
  rows: ReadonlyArray<Row>,
  self: number,
): ReadonlyArray<number> => {
  const above = new Set<number>();
  for (let at: number | undefined = self; at !== undefined && at > 1 && !above.has(at); at = rows.find((r) => r.pid === at)?.ppid) above.add(at);
  const found = cwds.filter((c) => copies.some((copy) => inside(copy, c.cwd))).map((c) => c.pid);
  for (let i = 0; i < found.length; i++) for (const r of rows) if (r.ppid === found[i] && !found.includes(r.pid)) found.push(r.pid);
  return [...new Set(found)].filter((pid) => !above.has(pid) && pid > 1);
};

const send = (pid: number, signal: NodeJS.Signals | 0) => {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
};

const read = (command: string, ...args: ReadonlyArray<string>) =>
  spawnSync(command, args, { encoding: "utf8", env: { PATH: "/usr/sbin:/usr/bin:/bin", LC_ALL: "C" }, maxBuffer: 64 * 1024 * 1024 }).stdout ?? "";

/** Stops every process left running in `copies`. Answers how many it stopped. */
export const stopLeftIn = (copies: ReadonlyArray<string>): number => {
  if (copies.length === 0) return 0;
  const folders = [...new Set(copies.flatMap((c) => [c, real(c)]))];
  const pids = strayPids(folders, cwdsOf(read("lsof", "-w", "-d", "cwd", "-F", "pn")), rowsOf(read("ps", "-A", "-o", "pid=,ppid=")), process.pid);
  if (pids.length === 0) return 0;
  for (const pid of pids) send(pid, "SIGTERM");
  const until = Date.now() + GRACE_MS;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < until && pids.some((pid) => send(pid, 0))) Atomics.wait(wait, 0, 0, 100);
  for (const pid of pids.filter((pid) => send(pid, 0))) send(pid, "SIGKILL");
  return pids.length;
};
