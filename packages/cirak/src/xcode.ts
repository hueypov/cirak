/**
 * Xcode keeps one build folder in DerivedData for each path it builds in, and never removes it. çırak builds in a new
 * path every time, so a copy's build folders go when the copy goes. Each one's `info.plist` names the project it was
 * made for (`WorkspacePath`). Any doubt about that keeps the folder: a wrong match deletes the owner's own builds.
 */
import { lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { inside, stopLeftIn } from "./strays.ts";

/** What `use` answers, or null when it throws. */
const orNull = <A>(use: () => A): A | null => {
  try {
    return use();
  } catch {
    return null;
  }
};

/**
 * `path` with its links resolved. The parts that are gone are added back to the nearest parent that is still there.
 * Throws when a link in it leads nowhere, or a part cannot be read: the place is not known then.
 */
const resolved = (path: string): string => {
  try {
    // Not plain `realpathSync`: it drops `link/..` before it looks at the link.
    return realpathSync.native(path);
  } catch (e) {
    if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) throw e;
    return join(resolved(dirname(path)), basename(path));
  }
};

const NAMED: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** XML text with its escapes read. Throws on one that XML does not have. */
const unescaped = (text: string): string =>
  text.replace(/&([^;]*);?/g, (all, name: string) => {
    const code = /^&#(?:x([0-9a-f]+)|([0-9]+));$/i.exec(all);
    const char = code ? String.fromCodePoint(code[1] ? parseInt(code[1], 16) : Number(code[2])) : all.endsWith(";") ? NAMED[name] : undefined;
    if (char === undefined) throw new Error(`not an XML escape: ${all}`);
    return char;
  });

/** The absolute `WorkspacePath` in an `info.plist`, which Xcode writes as XML; null when there is none. */
const workspacePathIn = (plist: string): string | null => {
  const found = /<plist[\s>].*?<key>WorkspacePath<\/key>\s*<string>([^<]*)<\/string>.*<\/plist>\s*$/s.exec(plist);
  const path = found ? unescaped(found[1]!) : "";
  return isAbsolute(path) ? path : null;
};

/** The build folders in `derived` made for a project in one of `folders`, which are resolved. */
const buildsFor = (derived: string, folders: ReadonlyArray<string>): ReadonlyArray<string> =>
  readdirSync(derived, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(derived, entry.name))
    .filter((build) =>
      orNull(() => {
        const path = workspacePathIn(readFileSync(join(build, "info.plist"), "utf8"));
        if (path === null) return false;
        const workspace = resolved(path);
        return folders.some((folder) => inside(folder, workspace));
      }),
    );

/**
 * Deletes the Xcode build folders made for projects in `copies`. Call it before the copies are removed: a link in a
 * copy can only be followed while it is there. Never throws; a build folder that cannot go stays, and does not stop
 * the others.
 */
export const dropXcodeBuilds = (copies: ReadonlyArray<string>): void => {
  orNull(() => {
    const derived = join(homedir(), "Library", "Developer", "Xcode", "DerivedData");
    const folders = copies.flatMap((copy) => orNull(() => resolved(copy)) ?? []);
    if (buildsFor(derived, folders).length === 0) return;
    // A build still running in a copy would write its folder again. Look again after: it may have made another.
    stopLeftIn(copies);
    for (const build of buildsFor(derived, folders)) orNull(() => rmSync(build, { recursive: true, force: true }));
  });
};
