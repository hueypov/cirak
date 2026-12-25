/**
 * The names of decision records (issue #132). A new one is written as a draft, `0000-<slug>.md`, in the work's own PR,
 * and code gives it that PR's number before the merge. Two PRs then cannot pick the same number. Pure.
 */

/** The folders a repo keeps its records in: tea's layout, then fabrika's. The number and the slug follow. */
const RECORD = /^((?:\.kalfa\/decisions|\.decisions)\/)(\d+)(-[^/]+\.md)$/;
const DRAFT = "0000";

/** Whether a path is a numbered decision record, a draft or not. */
export const isRecord = (path: string): boolean => RECORD.test(path);

/** Whether a path is a record that still waits for its PR's number. */
export const isDraft = (path: string): boolean => RECORD.exec(path)?.[2] === DRAFT;

/** The name a draft gets from its PR: the number, padded to four digits. */
export const numberedAs = (draft: string, pr: number): string => draft.replace(RECORD, `$1${String(pr).padStart(DRAFT.length, "0")}$3`);
