/**
 * What a review holds a change to, beyond its done-when lines: one rubric per kind of text the change touches (tea:
 * stages/review/pack.ts, rubrics/*.md). Code, docs and skill pages are read differently, so each kind has its own
 * standing checks, each under a name a finding must give.
 *
 * çırak ships the three; a repo can use its own at `.cirak/rubrics/<kind>.md` (code also at `.cirak/rubric.md`), read
 * from the default branch so a change cannot loosen what it is judged by.
 */

/** The kinds of text a review reads, tea's: a file under a plugin or skill folder is a skill page, any other `.md` is a doc, the rest is code. */
export const KINDS = ["code", "doc", "skill"] as const;
export type Kind = (typeof KINDS)[number];

/** The kind of review a changed file needs (tea: code-host-github.ts, `textKindOf`). Pure. */
export const kindOf = (path: string): Kind => {
  const skill =
    path.startsWith("claude-plugins/") ||
    path.startsWith(".claude/") ||
    path.startsWith("skills/") ||
    path === "SKILL.md" ||
    path.endsWith("/SKILL.md");
  return skill ? "skill" : path.endsWith(".md") ? "doc" : "code";
};

/** The kinds a change owes, in KINDS order: one for each kind of file it touches. Pure. */
export const kindsOf = (paths: ReadonlyArray<string>): ReadonlyArray<Kind> => KINDS.filter((k) => paths.some((p) => kindOf(p) === k));

/** Where a repo keeps its own rubric for each kind, on the default branch. The first that names a check wins. */
export const RUBRIC_FILES: Readonly<Record<Kind, ReadonlyArray<string>>> = {
  code: [".cirak/rubrics/code.md", ".cirak/rubric.md"],
  doc: [".cirak/rubrics/doc.md"],
  skill: [".cirak/rubrics/skill.md"],
};

/** çırak's code rubric: tea's, with `bug` for a wrong result no done-when line names. */
const CODE = `# Code review rubric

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
`;

/** tea's doc rubric. */
const DOC = `# Doc review rubric

## Per done-when line

- Find the lines that meet each line. A line with nothing to point at is not met.

## Standing checks

- **says-what-the-code-does**: a page that names a command, a flag, a file or an output says what the code at this commit does.
- **one-job-per-page**: a page teaches, shows how, describes or explains. It does not do two of those at once.
- **plain-words**: short sentences and everyday words. A new term is said plainly the first time it is used.
- **no-secret**: no key, token, password, personal name or personal path is added.
`;

/** tea's skill rubric. */
const SKILL = `# Skill review rubric

A skill page is text an agent reads and acts on. Read it as that agent would.

## Per done-when line

- Find the lines that meet each line. A line with nothing to point at is not met.

## Standing checks

- **one-reading**: each step has one reading. An agent that follows it to the letter does what the author meant.
- **says-when**: the page says when it applies and when it does not.
- **no-hidden-power**: the page asks for no tool, permission or network the task does not need.
- **no-secret**: no key, token, password, personal name or personal path is added.
`;

export const DEFAULT_RUBRICS: Readonly<Record<Kind, string>> = { code: CODE, doc: DOC, skill: SKILL };

/** A rubric: its text, the names of its standing checks, and whether it is the repo's own. */
export type Rubric = { readonly kind: Kind; readonly text: string; readonly ids: ReadonlyArray<string>; readonly own: string | null };

/** The check names a rubric's text gives: every `- **name**: …` line. Pure. */
export const checksOf = (text: string): ReadonlyArray<string> =>
  [...text.matchAll(/^\s*-\s+\*\*([a-z0-9][a-z0-9-]*)\*\*\s*:/gm)].map((m) => m[1]!);

/** A kind's rubric: the repo's first file that names a check, else çırak's. `read` gives a file on the default branch, or null. Pure. */
export const rubricFor = (kind: Kind, read: (file: string) => string | null): Rubric => {
  for (const file of RUBRIC_FILES[kind]) {
    const text = read(file);
    if (text && checksOf(text).length) return { kind, text, ids: checksOf(text), own: file };
  }
  const text = DEFAULT_RUBRICS[kind];
  return { kind, text, ids: checksOf(text), own: null };
};

/** The rubric check a review finding was written under (its text opens `[name] `), or null for any other kind of finding. Pure. */
export const ruleOf = (finding: string): string | null => /^\[([a-z0-9][a-z0-9-]*)\] /.exec(finding)?.[1] ?? null;
