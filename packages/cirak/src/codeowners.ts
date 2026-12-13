/**
 * The repo's CODEOWNERS, as committed on the default branch: who must see a change to which files. A change that
 * touches files owned by someone other than the person running çırak waits for the owner's yes before merging.
 */

/** Where GitHub looks for the file, in its order: the first one found is the one it uses. */
export const CODEOWNERS_FILES = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"] as const;

export type OwnerRule = { readonly pattern: string; readonly owners: ReadonlyArray<string>; readonly match: RegExp };

const escape = (text: string) => text.replace(/[.+^${}()|[\]\\]/g, "\\$&");

/**
 * A CODEOWNERS pattern as a regex over repo paths, by GitHub's rules: a leading or inner `/` anchors it to the root,
 * otherwise it matches at any depth; `*` stays within one folder and `**` crosses them; a pattern names a file or a
 * whole folder, except one ending in `/*`, which names only the folder's own files.
 */
export const patternOf = (pattern: string): RegExp => {
  const trimmed = pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
  const anchored = trimmed.startsWith("/") || trimmed.slice(0, -1).includes("/");
  const body = (trimmed.startsWith("/") ? trimmed.slice(1) : trimmed)
    .split(/(\*\*\/|\/\*\*|\*|\?)/)
    .map((part) =>
      part === "**/" ? "(?:.*/)?" : part === "/**" ? "/.*" : part === "*" ? "[^/]*" : part === "?" ? "[^/]" : escape(part),
    )
    .join("");
  const deeper = trimmed.endsWith("/*") ? "" : "(?:/.*)?";
  return new RegExp(`^${anchored ? "" : "(?:.*/)?"}${body}${deeper}$`);
};

/** The rules of a CODEOWNERS text, in order. Comments and blank lines are skipped. Pure. */
export const ownerRulesOf = (text: string): ReadonlyArray<OwnerRule> =>
  text.split("\n").flatMap((line) => {
    const [pattern, ...owners] = line.replace(/(^|\s)#.*$/, "").trim().split(/\s+/);
    return pattern ? [{ pattern, owners, match: patternOf(pattern) }] : [];
  });

/** Who owns `path`: the last rule that matches it wins, and a rule with no owners frees the path. Pure. */
export const ownersOf = (rules: ReadonlyArray<OwnerRule>, path: string): ReadonlyArray<string> =>
  rules.findLast((rule) => rule.match.test(path))?.owners ?? [];

export type Owned = { readonly files: readonly [string, ...string[]]; readonly owners: readonly [string, ...string[]] };

/**
 * The changed files someone other than `me` (a GitHub login, without `@`) owns, and those owners; null when there are
 * none. `me` is who runs çırak: a repo where they own everything never waits on this. Pure.
 */
export const ownedOf = (rules: ReadonlyArray<OwnerRule>, files: ReadonlyArray<string>, me: string): Owned | null => {
  const self = `@${me}`.toLowerCase();
  const hits = files.flatMap((path) => {
    const others = ownersOf(rules, path).filter((o) => o.toLowerCase() !== self);
    return others.length ? [{ path, others }] : [];
  });
  const [first, ...rest] = hits.map((h) => h.path);
  const [owner, ...more] = [...new Set(hits.flatMap((h) => h.others))];
  return first !== undefined && owner !== undefined ? { files: [first, ...rest], owners: [owner, ...more] } : null;
};
