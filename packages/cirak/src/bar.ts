/**
 * The bar for what is worth building, from tea's sort: six ways an issue is a "no". Triage's "no" names one by id, and
 * its reason opens with the rule's fixed words, so anyone sees at a glance which "no" it is and which may come back.
 * A "no" that is none of these does not read: triage asks the owner instead.
 */

export const NO_RULES = [
  {
    id: "already_fixed",
    rule: "The issue asks for a fix or a change that a merged change on the default branch already made.",
    opens: "superseded: already done on the default branch",
  },
  {
    id: "target_removed",
    rule: "The issue is about code, a feature or a page that has since been deleted, so there is nothing left to change.",
    opens: "won't do: what this targets was removed",
  },
  {
    id: "duplicate",
    rule: "Another issue, open or closed, is the same change or the same problem. Set duplicateOf to its number.",
    opens: "duplicate",
  },
  {
    id: "replaced",
    rule: "A later design or issue answers the same question in a different way.",
    opens: "superseded: replaced by a later design",
  },
  {
    id: "settled_no",
    rule: "The issue asks again for something a decision record or the owner already turned down, and brings no new fact.",
    opens: "won't do: already ruled out; reopen only with a new fact",
  },
  {
    id: "not_work",
    rule: "The issue asks for no change: a standing note, a placeholder, a tracking page or a question.",
    opens: "won't do: not a work item",
  },
] as const;

export type NoRule = (typeof NO_RULES)[number]["id"];

export const NO_IDS: ReadonlyArray<string> = NO_RULES.map((r) => r.id);

/** The bar as triage reads it. */
export const barText = (): string => NO_RULES.map((r) => `- \`${r.id}\`: ${r.rule}`).join("\n");

/** The fixed words a "no" under `rule` opens with. */
export const opensOf = (rule: NoRule): string => NO_RULES.find((r) => r.id === rule)!.opens;
