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

/** A review on GitHub, as the approval reads it. */
export type Review = { readonly login: string | null; readonly state: string; readonly commit: string | null };

/**
 * Whose yes a merge needs, from CODEOWNERS, by tea's rule (code-host-github.ts, `approvedBy`; ship/gate.ts
 * `BY_APPROVAL`). For each changed file with owners:
 *
 *   only `me` owns it        my own yes, in my chat (tea: the sole owner's self-approval at the head)
 *   someone else owns it     an approving GitHub review of `head` by one of its owners, not by `me` (the PR's author)
 *
 *   not_needed   no changed file has an owner
 *   given        every file has its yes (`mine`: whether I said mine)
 *   missing      some file waits: `wants` says on whom
 *   unknown      a file only a team owns has no approving review: code cannot tell who is in the team
 *
 * Pure.
 */
export type Approval =
  | { readonly _tag: "not_needed" | "given" }
  | { readonly _tag: "missing" | "unknown"; readonly wants: readonly [string, ...string[]] };

export const approvalOf = (
  rules: ReadonlyArray<OwnerRule>,
  files: ReadonlyArray<string>,
  me: string,
  mine: boolean,
  reviews: ReadonlyArray<Review>,
  head: string,
): Approval => {
  const self = `@${me}`.toLowerCase();
  const approvers = new Set(
    reviews
      .filter((r) => r.state === "APPROVED" && r.commit === head && r.login !== null && r.login.toLowerCase() !== me.toLowerCase())
      .map((r) => `@${r.login!.toLowerCase()}`),
  );
  const owned = files.map((path) => ({ path, owners: ownersOf(rules, path) })).filter((f) => f.owners.length > 0);
  if (owned.length === 0) return { _tag: "not_needed" };
  const missing: Array<string> = [];
  const unknown: Array<string> = [];
  for (const f of owned) {
    const lower = f.owners.map((o) => o.toLowerCase());
    if (lower.every((o) => o === self)) {
      if (!mine) missing.push(`your yes for ${f.path} (CODEOWNERS gives it to you)`);
      continue;
    }
    if (lower.some((o) => approvers.has(o))) continue;
    const others = f.owners.filter((o) => o.toLowerCase() !== self);
    const line = `an approving GitHub review at ${head.slice(0, 7)} from ${others.join(" or ")} for ${f.path}`;
    if (others.every((o) => o.includes("/"))) unknown.push(line);
    else missing.push(line);
  }
  const [u, ...us] = unknown;
  if (u !== undefined) return { _tag: "unknown", wants: [u, ...us] };
  const [m, ...ms] = missing;
  return m !== undefined ? { _tag: "missing", wants: [m, ...ms] } : { _tag: "given" };
};
