import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type GithubChecks, loadCommitted, repoFile } from "./config.ts";

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

/** Keep comments and formatting. Re-read the edit so a match in a multiline command cannot change it. */
const edited = (text: string, path: string, github: GithubChecks | null) => {
  const before = loadCommitted(text, path);
  if (before.github === github) return text;
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const setting = github === null ? "" : `github = "${github}"`;
  const header = /^[ \t]*\[\s*checks\s*\][ \t]*(?:#[^\r\n]*)?$/m;
  const key = /^[ \t]*(?:checks\s*\.\s*)?github[ \t]*=[ \t]*["'][^"'\r\n]*["']/m;
  let next: string;
  if (before.github !== null) {
    next = github === null
      ? text.replace(new RegExp(key.source + "[ \t]*(?:\\r?\\n)?", "m"), "")
      : text.replace(key, (line) => line.replace(/["'][^"']*["']$/, JSON.stringify(github)));
  } else if (header.test(text)) {
    next = text.replace(header, (line) => line + newline + setting);
  } else {
    next = text + newline + "[checks]" + newline + setting + newline;
  }
  if (!isDeepStrictEqual(loadCommitted(next, path), { ...before, github })) {
    throw new Error(`Cannot safely edit checks.github in ${path}`);
  }
  return next;
};

const workflows = (root: string, folder: string) => {
  const parent = join(root, folder);
  const dir = join(parent, "workflows");
  for (const path of [parent, dir]) {
    const entry = stat(path);
    if (entry && !entry.isDirectory()) throw new Error(`Unsafe workflow directory: ${path}`);
  }
  return dir;
};

export const switchCi = (root: string, github: GithubChecks | null): void => {
  if (github !== null && !["none", "every", "required"].includes(github)) throw new Error("Invalid checks.github");
  const path = repoFile(root);
  const file = stat(path);
  if (file && !file.isFile()) throw new Error(`Unsafe settings file: ${path}`);
  const text = file ? readFileSync(path, "utf8") : "";
  const next = edited(text, path, github);
  const active = workflows(root, ".github");
  const parked = workflows(root, ".cirak");
  const [from, to] = github === "none" ? [active, parked] : [parked, active];
  const entries = stat(from) ? readdirSync(from, { withFileTypes: true }) : [];
  const names = entries
    .filter((entry) => entry.isFile() && entry.name !== "mutation.yaml" && /\.ya?ml$/.test(entry.name))
    .map((entry) => entry.name)
    .filter((name) => /^# cirak: managed(?:\r?\n|$)/.test(readFileSync(join(from, name), "utf8")));
  for (const name of names) {
    if (stat(join(to, name))) throw new Error(`Workflow destination occupied: ${join(to, name)}`);
  }

  const temp = path + "." + randomUUID();
  const linked: string[] = [];
  try {
    if (text !== next) writeFileSync(temp, next, { flag: "wx", mode: file?.mode });
    if (names.length) mkdirSync(to, { recursive: true });
    // Reserve every destination without overwriting a file even if it appeared after the preflight.
    for (const name of names) {
      linkSync(join(from, name), join(to, name));
      linked.push(name);
    }
    for (const name of names) unlinkSync(join(from, name));
    if (text !== next) renameSync(temp, path);
  } catch (error) {
    for (const name of linked) {
      if (!stat(join(from, name))) linkSync(join(to, name), join(from, name));
      unlinkSync(join(to, name));
    }
    throw error;
  } finally {
    rmSync(temp, { force: true });
  }
};
