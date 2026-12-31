/**
 * Which other open lanes plan to change the same files as a waiting plan. A lane's plan comment on its issue carries the
 * plan's files in a form code reads back, and a drop's comment the dropped ones, so lanes on other machines can be
 * compared. All pure; work.ts does the reads.
 */
import type { IssueComment } from "./forge.ts";
import { canWrite, OWN_COMMENT } from "./review.ts";

/** The longest the overlap check may take, in milliseconds. */
export const OVERLAP_LIMIT = 10_000;

/** How the comment of a plan starts, after çırak's mark. */
export const PLAN_READY = "Plan ready.";
/** How the comment of a lane the owner closed starts, after çırak's mark. */
export const CLOSED_BY_OWNER = "Closed by the owner:";

/** How the comment of rule changes the owner dropped starts, after çırak's mark. */
export const RULES_DROPPED = "The owner dropped these rule changes:";

const PLAN_LIST = "<!-- cirak:files ";
const DROP_LIST = "<!-- cirak:dropped ";
const LIST_END = " -->";

/** Paths as the last line of a comment, which GitHub does not show. No path can end the HTML comment early. */
const hidden = (start: string, files: ReadonlyArray<string>): string =>
  `${start}${JSON.stringify(files).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")}${LIST_END}`;

/** The plan's files, as the last line of its comment. */
export const fileListOf = (files: ReadonlyArray<string>): string => hidden(PLAN_LIST, files);
/** The dropped rule files, as the last line of the drop's comment. */
export const dropListOf = (files: ReadonlyArray<string>): string => hidden(DROP_LIST, files);

/** The files a lane plans to change, or why they could not be read. */
export type LaneFiles = { readonly files: ReadonlyArray<string> } | { readonly unread: string };

/** The last line's list, or null when it is not a whole list of paths. */
const lastLineOf = (body: string, start: string): ReadonlyArray<string> | null => {
  const last = body.trimEnd().split("\n").at(-1)!;
  if (!last.startsWith(start) || !last.endsWith(LIST_END)) return null;
  try {
    const files: unknown = JSON.parse(last.slice(start.length, -LIST_END.length));
    return Array.isArray(files) && files.every((file) => typeof file === "string") ? files : null;
  } catch {
    return null;
  }
};

/**
 * The files a comment lists under the mark `start`. Only its last line counts, so text in the plan or the owner's note
 * cannot pass as the list. No mark at all, as from an older çırak, is no files; a mark without a whole list is unread.
 */
const listedIn = (body: string, start: string, what: string): LaneFiles => {
  if (!body.includes(start)) return { files: [] };
  const files = lastLineOf(body, start);
  return files ? { files } : { unread: `the hidden file list in its ${what} comment is damaged` };
};

/**
 * The files a lane plans to change, from its issue's comments, oldest first: the list in its newest plan comment,
 * without the rule files the owner dropped after that plan. Empty when the owner closed the lane after that plan, or
 * when that plan has no list. Only çırak's comments by someone with write access count.
 */
export const plannedFilesIn = (comments: ReadonlyArray<IssueComment>): LaneFiles => {
  const own = comments.filter(canWrite).map((c) => c.body);
  const starts = (body: string, start: string) => body.startsWith(`${OWN_COMMENT}${start}`);
  const at = own.findLastIndex((body) => starts(body, PLAN_READY) || starts(body, CLOSED_BY_OWNER));
  const newest = own[at];
  if (newest === undefined || !starts(newest, PLAN_READY)) return { files: [] };
  const planned = listedIn(newest, PLAN_LIST, "plan");
  if ("unread" in planned) return planned;
  const dropped = new Set<string>();
  for (const body of own.slice(at + 1).filter((body) => starts(body, RULES_DROPPED))) {
    const drop = listedIn(body, DROP_LIST, "dropped rule changes");
    if ("unread" in drop) return drop;
    for (const file of drop.files) dropped.add(file);
  }
  return { files: planned.files.filter((file) => !dropped.has(file)) };
};

/** Files nearly every change touches, in any folder: naming them would make the warning noise. */
const NOISE: ReadonlySet<string> = new Set([
  "README.md",
  "CHANGELOG.md",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "uv.lock",
  "poetry.lock",
  "Gemfile.lock",
  "go.sum",
  "composer.lock",
  "Package.resolved",
]);

/** The files worth a warning when another lane plans to change them too. */
export const comparable = (files: ReadonlyArray<string>): ReadonlyArray<string> =>
  files.filter((file) => !NOISE.has(file.slice(file.lastIndexOf("/") + 1)));

/** Another open lane: the files it plans to change, or why they could not be read. */
export type OtherLane = { readonly number: number; readonly assignees: ReadonlyArray<string> } & LaneFiles;

/** What the message says when the open lanes could not be listed. */
export const uncheckedText = (why: string): string => `Could not check whether other open lanes change the same files: ${why}`;

/**
 * What the message says above a plan that changes `mine`; empty when nothing overlaps and every lane was read. Only
 * paths from `mine` are named, so text in another issue never reaches the chat.
 */
export const overlapText = (mine: ReadonlyArray<string>, others: ReadonlyArray<OtherLane>): string => {
  const shared = others.flatMap((lane) => {
    if ("unread" in lane) return [];
    const files = mine.filter((file) => lane.files.includes(file));
    if (files.length === 0) return [];
    const who = lane.assignees.map((login) => `@${login}`).join(", ") || "unassigned";
    return [`- #${lane.number} (${who}): ${files.map((file) => `\`${file}\``).join(", ")}`];
  });
  const unread = others.flatMap((lane) => ("unread" in lane ? [`- #${lane.number}: ${lane.unread}`] : []));
  return [
    ...(shared.length ? [`Warning: other open lanes plan to change the same files. This does not block the plan.\n${shared.join("\n")}`] : []),
    ...(unread.length ? [`Could not check whether these open lanes change the same files:\n${unread.join("\n")}`] : []),
  ].join("\n\n");
};
