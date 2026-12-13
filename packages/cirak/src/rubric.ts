/**
 * What a review holds a change to, beyond its done-when lines: a rubric of standing checks, each under an id a finding
 * must name. çırak ships one; a repo can use its own at `.cirak/rubric.md`, read from the default branch so a PR cannot
 * loosen what it is judged by.
 */

export const RUBRIC_FILE = ".cirak/rubric.md";

/** çırak's rubric, from tea's code rubric, with `bug` and `repo-rules` for what no other check names. */
export const DEFAULT_RUBRIC = `# Code review rubric

## Per done-when line

- Find the lines that meet each line. A line with nothing to point at is not met.
- A line about behavior needs a test that would fail without the change. Name the test.

## Standing checks

- **bug**: the change does what it means to: no wrong result, crash, or broken edge case.
- **tests-prove-it**: each new behavior has a test, and the test would fail if the change were taken out.
- **no-silent-catch**: an error that is caught is handed on or reported, never dropped.
- **no-guess-on-unknown**: a value that could not be read is not taken as a pass, a zero or an empty list.
- **smallest-change**: nothing changed that the issue does not need: no renames, moves or reformatting beside the change.
- **no-secret**: no key, token, password or personal path is added.
- **repo-rules**: the change keeps the repo's own rules (AGENTS.md, CLAUDE.md).
`;

export type Rubric = { readonly text: string; readonly ids: ReadonlyArray<string> };

/** The rule ids a rubric names: every \`- **id**: …\` line. Pure. */
export const rubricOf = (text: string): Rubric => ({
  text,
  ids: [...text.matchAll(/^\s*-\s+\*\*([a-z0-9][a-z0-9-]*)\*\*\s*:/gm)].map((m) => m[1]!),
});

/** The repo's rubric if it has one that names at least one rule, else çırak's. Pure. */
export const chooseRubric = (repoText: string | null): Rubric => {
  const own = repoText ? rubricOf(repoText) : null;
  return own && own.ids.length > 0 ? own : rubricOf(DEFAULT_RUBRIC);
};
