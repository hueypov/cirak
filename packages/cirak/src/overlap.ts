/**
 * Which other open lanes plan to change the same files as a waiting plan. A lane's plan comment on its issue carries the
 * plan's files in a form code reads back, so lanes on other machines can be compared. All pure; work.ts does the reads.
 */
import type { IssueComment } from "./forge.ts";
import { canWrite, OWN_COMMENT } from "./review.ts";

/** The longest the overlap check may take, in milliseconds. */
export const OVERLAP_LIMIT = 10_000;

/** How the comment of a plan starts, after çırak's mark. */
export const PLAN_READY = "Plan ready.";
/** How the comment of a lane the owner closed starts, after çırak's mark. */
export const CLOSED_BY_OWNER = "Closed by the owner:";

const LIST_START = "<!-- cirak:files ";
const LIST_END = " -->";

/** The plan's files as the last line of its comment, which GitHub does not show. No path can end the HTML comment early. */
export const fileListOf = (files: ReadonlyArray<string>): string =>
  `${LIST_START}${JSON.stringify(files).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")}${LIST_END}`;

/** The files a plan comment lists. Only its last line counts, so text in the plan cannot pass as the list. */
const listedIn = (body: string): ReadonlyArray<string> => {
  const last = body.trimEnd().split("\n").at(-1)!;
  if (!last.startsWith(LIST_START) || !last.endsWith(LIST_END)) return [];
  try {
    const files: unknown = JSON.parse(last.slice(LIST_START.length, -LIST_END.length));
    return Array.isArray(files) ? files.filter((file) => typeof file === "string") : [];
  } catch {
    return [];
  }
};

/**
 * The files a lane plans to change, from its issue's comments, oldest first: the list in its newest plan comment. Empty
 * when the owner closed the lane after that plan, or when that plan has no list. Only çırak's comments by someone with
 * write access count.
 */
export const plannedFilesIn = (comments: ReadonlyArray<IssueComment>): ReadonlyArray<string> => {
  const newest = comments.findLast(
    (c) => canWrite(c) && [PLAN_READY, CLOSED_BY_OWNER].some((start) => c.body.startsWith(`${OWN_COMMENT}${start}`)),
  );
  return newest?.body.startsWith(`${OWN_COMMENT}${PLAN_READY}`) ? listedIn(newest.body) : [];
};

/** Files nearly every change touches, in any folder: naming them would make the warning noise. */
const NOISE: ReadonlySet<string> = new Set([
  "README.md",
  "CHANGELOG.md",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "Cargo.lock",
]);

/** The files worth a warning when another lane plans to change them too. */
export const comparable = (files: ReadonlyArray<string>): ReadonlyArray<string> =>
  files.filter((file) => !NOISE.has(file.slice(file.lastIndexOf("/") + 1)));

/** Another open lane: the files it plans to change, or why they could not be read. */
export type OtherLane = { readonly number: number; readonly assignees: ReadonlyArray<string> } & (
  | { readonly files: ReadonlyArray<string> }
  | { readonly unread: string }
);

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
