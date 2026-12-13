/**
 * The files that judge the work: the rules agents follow, çırak's settings, the rubric, CI and mutation settings. A
 * change may not loosen what it is judged by on its own, so one that touches these, or switches a mutant off with a
 * `Stryker disable` comment, merges only after the owner's yes, with each place named.
 */
import { patternOf } from "./codeowners.ts";

/** CODEOWNERS-style patterns; a repo adds its own with `[exam] paths`. */
export const EXAM_PATHS = [
  "AGENTS.md",
  "CLAUDE.md",
  "/.cirak.toml",
  "/.cirak/",
  "/.kalfa/",
  "/stryker.conf*",
  "/stryker.config.*",
  "/.github/workflows/",
  "/.github/CODEOWNERS",
  "/CODEOWNERS",
  "/docs/CODEOWNERS",
] as const;

/** An added line, where the change put it. */
export type Added = { readonly path: string; readonly line: number; readonly text: string };

/** Every line a unified diff (`git diff -U0`) adds, with its file and line number in the new text. Pure. */
export const addedLines = (diff: string): ReadonlyArray<Added> => {
  const added: Array<Added> = [];
  let path: string | null = null;
  let line = 0;
  for (const row of diff.split("\n")) {
    if (row.startsWith("+++ ")) path = row === "+++ /dev/null" ? null : row.slice(4).replace(/^b\//, "");
    else if (row.startsWith("@@")) line = Number(/\+(\d+)/.exec(row)?.[1] ?? 0);
    else if (row.startsWith("+") && path !== null) added.push({ path, line: line++, text: row.slice(1) });
    else if (row.startsWith(" ")) line++;
  }
  return added;
};

/** Why the owner must say yes before this merges, from the changed files and the diff; empty when nothing judges itself. Pure. */
export const examReasons = (files: ReadonlyArray<string>, diff: string, extra: ReadonlyArray<string>): ReadonlyArray<string> => {
  const patterns = [...EXAM_PATHS, ...extra].map(patternOf);
  const judged = files.filter((path) => patterns.some((p) => p.test(path)));
  const disables = addedLines(diff).filter((a) => /Stryker\s+disable/i.test(a.text));
  return [
    ...(judged.length ? [`it changes files that judge the work: ${judged.join(", ")}`] : []),
    ...(disables.length ? [`it switches mutants off: ${disables.map((d) => `${d.path}:${d.line}`).join(", ")}`] : []),
  ];
};
