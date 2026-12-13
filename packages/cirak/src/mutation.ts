/**
 * The mutation step, for TypeScript and JavaScript repos tested with vitest. After the checks pass, code runs StrykerJS
 * on the source lines the change added: each mutant is a small break in the code, and one no test catches (a survivor)
 * is behaviour the tests do not pin down. Survivors start a fix round that may only add tests. No agent decides what
 * to mutate.
 *
 * Stryker is added to a throwaway copy with the repo's own package manager, so it resolves the repo's vitest and
 * TypeScript; nothing in the project changes.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { withCopy } from "./check.ts";
import type { Config } from "./config.ts";
import type { Added } from "./exam.ts";
import { isTestPath } from "./tests.ts";

const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/** A source file Stryker can mutate: TS or JS, not a test, not a type declaration, not a config file. Pure. */
export const isMutable = (path: string): boolean =>
  SOURCE.test(path) && !isTestPath(path) && !/\.d\.[mc]?ts$/.test(path) && !/(^|\/)[^/]*\.config\.[a-z]+$/.test(path);

/** A seeded shuffle, so the same lane mutates the same lines every round. Pure. */
const shuffled = <A>(items: ReadonlyArray<A>, seed: number): ReadonlyArray<A> => {
  const out = [...items];
  let s = seed >>> 0 || 1;
  for (let i = out.length - 1; i > 0; i--) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
};

/**
 * The lines to mutate: the added lines of mutable files, at most `max` of them (a seeded sample when there are more),
 * as Stryker's `path:first-last` ranges, in file order. Blank and comment-only lines are left out. Pure.
 */
export const rangesOf = (added: ReadonlyArray<Added>, max: number, seed: number): ReadonlyArray<string> => {
  const code = added.filter((a) => isMutable(a.path) && a.text.trim() && !/^\s*(\/\/|\/\*|\*)/.test(a.text));
  const picked = (code.length > max ? shuffled(code, seed).slice(0, max) : code)
    .slice()
    .sort((a, b) => (a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1));
  const ranges: Array<{ path: string; first: number; last: number }> = [];
  for (const a of picked) {
    const open = ranges.at(-1);
    if (open && open.path === a.path && open.last + 1 === a.line) open.last = a.line;
    else ranges.push({ path: a.path, first: a.line, last: a.line });
  }
  return ranges.map((r) => `${r.path}:${r.first}-${r.last}`);
};

type Mutant = {
  readonly mutatorName: string;
  readonly replacement?: string;
  readonly status: string;
  readonly location: { readonly start: { readonly line: number; readonly column: number }; readonly end: { readonly line: number; readonly column: number } };
};
type Report = { readonly files: Record<string, { readonly source: string; readonly mutants: ReadonlyArray<Mutant> }> };

/** Text in error and log messages: a mutant there changes only words, and no test should pin those down. */
const MESSAGE_LINE = /\bthrow\b|Error\(|console\.|\blog(ger)?\.|\bwarn\(|\.message\b|logWarning|logError/;
const MESSAGE_MUTATORS = new Set(["StringLiteral", "TemplateLiteral"]);

/** Survivors in a Stryker JSON report, as lines a fixer reads, minus mutants in error and log text. `prefix`: the package's path in the repo. Pure. */
export const survivorsOf = (report: Report, prefix = ""): ReadonlyArray<string> =>
  Object.entries(report.files).flatMap(([path, file]) => {
    const lines = file.source.split("\n");
    return file.mutants
      .filter((m) => m.status === "Survived" || m.status === "NoCoverage")
      .filter((m) => !(MESSAGE_MUTATORS.has(m.mutatorName) && MESSAGE_LINE.test(lines[m.location.start.line - 1] ?? "")))
      .map((m) => {
        const { start, end } = m.location;
        const was =
          start.line === end.line
            ? (lines[start.line - 1] ?? "").slice(start.column - 1, end.column - 1)
            : `${(lines[start.line - 1] ?? "").slice(start.column - 1)} …`;
        const why = m.status === "NoCoverage" ? " (no test runs this line)" : "";
        return `${join(prefix, path)}:${start.line} ${m.mutatorName}: \`${was.trim()}\` → \`${(m.replacement ?? "").trim()}\`${why}`;
      });
  });

/** The folder of the package that owns `path` (its nearest package.json), if that package tests with vitest. */
const vitestPackageOf = (copy: string, path: string): string | null => {
  for (let dir = dirname(join(copy, path)); dir.startsWith(copy); dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) return /"vitest"\s*:/.test(readFileSync(manifest, "utf8")) ? dir : null;
    if (dir === copy) break;
  }
  return null;
};

/** How to add dev packages with the repo's own package manager, by its lockfile. */
const addCommand = (copy: string): ReadonlyArray<string> =>
  existsSync(join(copy, "pnpm-lock.yaml"))
    ? ["pnpm", "add", "-D", "--silent"]
    : existsSync(join(copy, "yarn.lock"))
      ? ["yarn", "add", "-D", "--silent"]
      : existsSync(join(copy, "bun.lockb")) || existsSync(join(copy, "bun.lock"))
        ? ["bun", "add", "-d"]
        : ["npm", "install", "--no-save", "--silent"];

const STRYKER = ["@stryker-mutator/core@9", "@stryker-mutator/vitest-runner@9"];

export type Mutation =
  /** Nothing to mutate: no added source line in a package tested with vitest. */
  | { readonly _tag: "Skipped" }
  | { readonly _tag: "Done"; readonly mutated: number; readonly survivors: ReadonlyArray<string> }
  | { readonly _tag: "Broken"; readonly why: string };

const runIn = (cwd: string, command: ReadonlyArray<string>, seconds: number) => {
  const [bin, ...args] = command;
  const done = spawnSync(bin!, args, { cwd, encoding: "utf8", timeout: seconds * 1000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, CI: "1" } });
  const tail = `${done.stdout ?? ""}\n${done.stderr ?? ""}`.trim().split("\n").filter((l) => !/^\s+at /.test(l)).slice(-15).join("\n");
  return done.status === 0 ? null : done.error ? `${done.error.message}\n${tail}` : tail || `exit ${done.status}`;
};

/** Runs Stryker at `sha` on the chosen ranges, one run per package. */
export const mutate = (root: string, sha: string, ranges: ReadonlyArray<string>, config: Config): Mutation => {
  if (ranges.length === 0) return { _tag: "Skipped" };
  return withCopy(root, sha, config, (copy): Mutation => {
    const byPackage = new Map<string, Array<string>>();
    for (const range of ranges) {
      const pkg = vitestPackageOf(copy, range.slice(0, range.lastIndexOf(":")));
      if (pkg !== null) byPackage.set(pkg, [...(byPackage.get(pkg) ?? []), relative(pkg, join(copy, range))]);
    }
    if (byPackage.size === 0) return { _tag: "Skipped" };
    const survivors: Array<string> = [];
    for (const [pkg, mine] of byPackage) {
      const added = runIn(pkg, [...addCommand(copy), ...STRYKER], config.within);
      if (added !== null) return { _tag: "Broken", why: `could not add Stryker: ${added}` };
      const failed = runIn(
        pkg,
        [
          "npx", "--no-install", "stryker", "run",
          "--plugins", "@stryker-mutator/vitest-runner",
          "--testRunner", "vitest",
          "--coverageAnalysis", "perTest",
          "--reporters", "json",
          "--mutate", mine.join(","),
        ],
        config.within,
      );
      if (failed !== null) return { _tag: "Broken", why: `Stryker failed:\n${failed}` };
      const report = JSON.parse(readFileSync(join(pkg, "reports/mutation/mutation.json"), "utf8")) as Report;
      survivors.push(...survivorsOf(report, relative(copy, pkg)));
    }
    return { _tag: "Done", mutated: ranges.length, survivors };
  });
};
