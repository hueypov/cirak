/**
 * The bar for what is worth building, tea's (stages/sort/bar.ts): seven ways an issue is a "no", and four that look
 * like a no but are a yes. Triage's "no" names one by id, and its reason opens with the rule's fixed words, so anyone
 * sees at a glance which "no" it is and which may come back. A "no" that is none of these does not read.
 */

/** The seven ways an issue is a no, in tea's order. `needsCode`: use it only when the issue itself shows it. */
export const NO_RULES = [
  {
    id: "already_fixed",
    rule: "The issue asks for a fix or bump that a merged change on the default branch already made. This often means it was filed from an old checkout or against an older pinned tool.",
    opens: "superseded: already fixed on the default branch",
    needsCode: true,
    example: "the pinned tool lacked a command, and a version bump already added it",
  },
  {
    id: "target_removed",
    rule: "The issue is about code, a feature or a page that has since been deleted, so there is nothing left to fix.",
    opens: "won't do: the thing this targets was removed",
    needsCode: true,
    example: "a bug in a viewer after the whole viewer was deleted",
  },
  {
    id: "carried",
    rule: "Another open issue already carries the same work, or the same file in the same editing pass.",
    opens: "duplicate: folded into another issue that carries this work",
    needsCode: false,
    example: "a doc import sweep that an earlier sweep issue already covered",
  },
  {
    id: "replaced",
    rule: "The proposal was overtaken by a later design or umbrella issue that answers the same question in a different way.",
    opens: "superseded: replaced by a later design",
    needsCode: false,
    example: "a per-function verdict idea dropped after a test run, replaced by a staged pipeline",
  },
  {
    id: "settled_no",
    rule: "The issue asks again for something a decision record or an owner ruling already turned down, and brings no new fact.",
    opens: "won't do: already ruled out; reopen only with a new fact",
    needsCode: false,
    example: "an owner ruled to drop a wrapper layer and keep plain functions",
  },
  {
    id: "pipeline_tool",
    rule: "The bug is in the work-pipeline tool's own behavior (çırak, kalfa), not in this repo's code, config or pinned version. It belongs in the tool's own repo. Only a pin bump or a config line is work here.",
    opens: "won't do here: a bug in the pipeline tool itself; file it in the tool's repo",
    needsCode: false,
    example: "a pipeline command disagreeing with another command, fixed upstream",
  },
  {
    id: "not_work",
    rule: "The issue asks for no change. It is a standing readout, a placeholder or a tracking page.",
    opens: "won't do: not a work item",
    needsCode: false,
    example: "a standing readout issue that was never meant to be worked",
  },
] as const;

export type NoRule = (typeof NO_RULES)[number]["id"];

export const NO_IDS: ReadonlyArray<string> = NO_RULES.map((r) => r.id);

/** The four that look like a no and are a yes. */
export const STILL_YES = [
  {
    rule: "An issue that only looks done or out of date stays a yes. It is done only when a merged change that closes it is found.",
    example: "every 'already done' close a backlog sweep proposed turned out wrong",
  },
  {
    rule: "The first time a host of a library asks it for something new is a yes, even if the library may not grow. The owner rules on it.",
    example: "skip saving short-lived states: no new API, shipped as a how-to page",
  },
  {
    rule: "Not now is not no. Right work that nobody needs yet stays open.",
    example: "a feature taken out of a campaign but left open",
  },
  {
    rule: "A gap one user found is still a yes when it is a basic thing every user needs, or a real bug or wrong doc in what a package ships.",
    example: "a store had no delete; ruled a storage basic, not one host's feature",
  },
] as const;

/** The bar as triage reads it (tea's `barLines`). Pure. */
export const barText = (): string =>
  [
    "An issue is a no when one of these holds. Name the rule by its id; code opens the reason with the words shown.",
    ...NO_RULES.map((r) => `- \`${r.id}\`: ${r.rule}${r.needsCode ? " Use it only when the issue itself shows it." : ""} Reason: "${r.opens}". Example: ${r.example}.`),
    "These are still a yes, even when they look like a no:",
    ...STILL_YES.map((r) => `- ${r.rule} Example: ${r.example}.`),
    "When no rule above fits, the issue is a yes.",
  ].join("\n");

/** The fixed words a "no" under `rule` opens with. */
export const opensOf = (rule: NoRule): string => NO_RULES.find((r) => r.id === rule)!.opens;
