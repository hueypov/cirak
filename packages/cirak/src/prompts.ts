/**
 * çırak's step prompts, read from brief files in `packages/cirak/briefs/`. Each brief is tea's
 * (`tea-fabrika/frozen/programs/pipeline/briefs/*.md`): a frontmatter with `step`, `answer` and `slots`, then a body
 * with `{slot}` holes. Where çırak's wording differs from tea's, an HTML comment (`<!-- why: … -->`) sits next to the
 * change; the loader strips it, so the agent never sees it.
 */
import { readFileSync } from "node:fs";

export type BriefName = "triage" | "plan" | "exam" | "test-writer" | "test-writer-mutants" | "build" | "review";

export const BRIEF_NAMES: ReadonlyArray<BriefName> = ["triage", "plan", "exam", "test-writer", "test-writer-mutants", "build", "review"];

export interface Brief {
  readonly name: BriefName;
  readonly step: string;
  readonly answer: string;
  /** Slot name -> its description from the frontmatter. */
  readonly slots: Readonly<Record<string, string>>;
  /** After the frontmatter, with HTML comments stripped. */
  readonly body: string;
}

/** The briefs sit next to `src/`, so both the tests and the bin read them from the source tree. */
const BRIEFS = new URL("../briefs/", import.meta.url);

/** A slot hole: `{name}`. Only names the frontmatter declares count; any other `{…}` is literal text. */
const HOLE = /\{([A-Za-z_][A-Za-z0-9_-]*)\}/g;

/**
 * Reads the frontmatter: top-level `key: value` lines, and the `slots:` block of indented `name: description`
 * lines. A small subset of YAML, which is all tea's briefs use. Throws on anything else.
 */
const frontmatterOf = (name: BriefName, text: string): { readonly fields: Readonly<Record<string, string>>; readonly slots: Readonly<Record<string, string>> } => {
  const fields: Record<string, string> = {};
  const slots: Record<string, string> = {};
  let inSlots = false;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const slot = /^\s+([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (slot && inSlots) {
      slots[slot[1]!] = slot[2]!.trim();
      continue;
    }
    const field = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!field) throw new Error(`briefs/${name}.md: cannot read the frontmatter line ${JSON.stringify(line)}`);
    inSlots = field[1] === "slots" && field[2]!.trim() === "";
    if (!inSlots) fields[field[1]!] = field[2]!.trim();
  }
  return { fields, slots };
};

/**
 * Drops every HTML comment, and nothing else; a line that held only a comment goes with it. Each match ends at its
 * own comment's first `-->` (`(?:(?!-->)[\s\S])*`), so it never runs on into text after it or into a later comment.
 */
const stripComments = (text: string): string =>
  text
    .replace(/^[ \t]*<!--(?:(?!-->)[\s\S])*-->[ \t]*\n/gm, "")
    .replace(/<!--(?:(?!-->)[\s\S])*-->/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/** Reads one brief from its file. Throws if the file or its frontmatter is not there. */
export const loadBrief = (name: BriefName): Brief => {
  const text = readFileSync(new URL(`${name}.md`, BRIEFS), "utf8");
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!match) throw new Error(`briefs/${name}.md has no frontmatter`);
  const { fields, slots } = frontmatterOf(name, match[1]!);
  const step = fields["step"];
  const answer = fields["answer"];
  if (!step || !answer) throw new Error(`briefs/${name}.md: the frontmatter needs step and answer`);
  return { name, step, answer, slots, body: stripComments(match[2]!) };
};

/**
 * The brief's body with each `{slot}` replaced by its value. Throws, naming the slot, if a value is missing or is
 * not one of the brief's slots. Text in braces that is not a slot name stays as it is. Pure.
 */
export const fillBrief = (brief: Brief, values: Readonly<Record<string, string>>): string => {
  const known = Object.keys(brief.slots);
  const unknown = Object.keys(values).filter((k) => !known.includes(k));
  if (unknown.length) throw new Error(`briefs/${brief.name}.md has no slot ${unknown.join(", ")}`);
  const missing = known.filter((k) => !(k in values));
  if (missing.length) throw new Error(`briefs/${brief.name}.md needs a value for ${missing.join(", ")}`);
  return brief.body.replace(HOLE, (hole, key: string) => (known.includes(key) ? values[key]! : hole));
};
