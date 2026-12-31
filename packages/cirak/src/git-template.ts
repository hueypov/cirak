/**
 * For tests only. A git project costs dozens of git processes to build and one folder copy to repeat, so a test file
 * builds it once and each test changes a copy of its own.
 */
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Template = {
  /**
   * Copies the template's folder to `dir`, which is missing or empty. Git's own files in the copy name `dir`
   * where they named the template's folder, in either spelling of a linked temp folder.
   */
  readonly copyTo: (dir: string) => void;
  /** Deletes the template's folder. Copies made before keep working. */
  readonly drop: () => void;
};

/**
 * Git's own files under `dir` that may hold a path: a worktree's `.git` file, and all in a git folder but its objects.
 * `inGit`: `dir` is in a git folder already.
 */
const gitFilesIn = (dir: string, inGit = false): ReadonlyArray<string> => {
  const own = inGit || (existsSync(join(dir, "HEAD")) && existsSync(join(dir, "objects")));
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    // `objects/info` can name another repository's objects.
    if (entry.isDirectory()) return own && entry.name === "objects" ? gitFilesIn(join(path, "info"), true) : gitFilesIn(path, own);
    return entry.isFile() && (own || entry.name === ".git") ? [path] : [];
  });
};

/** One character per byte, so a file that is not text comes back as it was. */
const bytesOf = (text: string) => Buffer.from(text).toString("latin1");

/** Makes git's own files under `to` name `to` where they name `from`, each in the spelling that was used. */
const rename = (from: string, to: string): void => {
  // One spelling can end with the other (`/private/var/x` and `/var/x`), so the longer one goes first.
  const spellings = [
    { old: bytesOf(from), own: bytesOf(to) },
    { old: bytesOf(realpathSync(from)), own: bytesOf(realpathSync(to)) },
  ].toSorted((a, b) => b.old.length - a.old.length);
  for (const file of gitFilesIn(to)) {
    const text = readFileSync(file, "latin1");
    const now = spellings.reduce((all, { old, own }) => all.replaceAll(old, () => own), text);
    if (now !== text) writeFileSync(file, now, "latin1");
  }
};

/** A folder that `build` fills once, at the first `copyTo`. `build` gets the empty folder's path. */
export const templateOf = (build: (dir: string) => void): Template => {
  let built: string | null = null;
  const make = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "cirak-template-"));
    try {
      build(dir);
    } catch (e) {
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
    return dir;
  };
  return {
    copyTo: (dir) => {
      built ??= make();
      // `verbatimSymlinks`: else a relative link in the copy would lead into the template.
      cpSync(built, dir, { recursive: true, verbatimSymlinks: true });
      rename(built, dir);
    },
    drop: () => {
      if (built !== null) rmSync(built, { recursive: true, force: true });
      built = null;
    },
  };
};
