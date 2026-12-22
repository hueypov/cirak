/** GitHub's checks on a PR's head, and the verdict that joins them with the local checks. */
import { spawnSync } from "node:child_process";
import { type Repo, repoText } from "./forge.ts";
import type { Verdict } from "./local-checks.ts";

export type GithubContext = {
  readonly name: string;
  readonly kind: "check" | "status";
  readonly required: boolean;
  readonly state: "green" | "red" | "pending";
};
export type GithubEvidence = { readonly contexts: ReadonlyArray<GithubContext>; readonly complete: boolean };

/** GitHub's own contexts: çırak's status only repeats the local checks. */
const external = (evidence: GithubEvidence): ReadonlyArray<GithubContext> =>
  evidence.contexts.filter((c) => !(c.kind === "status" && c.name === "cirak/checks"));

const countedOf = (evidence: GithubEvidence, mode: "every" | "required"): ReadonlyArray<GithubContext> =>
  external(evidence).filter((c) => mode === "every" || c.required);

/** The counted checks that are red, each name once. */
export const redNames = (evidence: GithubEvidence | null, mode: "every" | "required"): ReadonlyArray<string> =>
  evidence ? [...new Set(countedOf(evidence, mode).filter((c) => c.state === "red").map((c) => c.name))] : [];

/** Whether GitHub's whole answer has no required check, and if so whether a job still runs that may bring one. */
export const noneRequired = (evidence: GithubEvidence | null): "idle" | "running" | null => {
  if (!evidence?.complete || countedOf(evidence, "required").length) return null;
  return external(evidence).some((c) => c.state === "pending") ? "running" : "idle";
};

export const githubVerdict = (evidence: GithubEvidence | null, mode: "every" | "required"): Verdict => {
  if (!evidence) return "stuck";
  const counted = countedOf(evidence, mode);
  if (counted.some((c) => c.state === "red")) return "red";
  if (!evidence.complete) return "stuck";
  return counted.length && counted.every((c) => c.state === "green") ? "green" : "pending";
};

export const joinedVerdict = (local: Verdict, github: Verdict | null): Verdict => {
  if (local === "red" || github === "red") return "red";
  if (local === "stuck" || github === "stuck") return "stuck";
  if (local === "pending" || github === "pending") return "pending";
  return "green";
};

export type CheckRun = {
  readonly id: number;
  readonly name: string;
  /** queued, in_progress, completed, … */
  readonly status: string;
  /** Set once completed: success, failure, cancelled, timed_out, … */
  readonly conclusion: string | null;
  /** The app that runs it: "github-actions" for a workflow job, whose id is the job's id. */
  readonly app: string | null;
};

export type Ci =
  /** No check on the commit. Never enough to merge. */
  | { readonly _tag: "None" }
  | { readonly _tag: "Pending"; readonly names: ReadonlyArray<string> }
  | { readonly _tag: "Green" }
  | { readonly _tag: "Red"; readonly failed: ReadonlyArray<CheckRun> };

const FINE = new Set(["success", "neutral", "skipped"]);

/** Where CI stands, from the given check runs of one commit. A re-run counts, not the run it replaced. Red wins over pending, so a fix starts early. Pure. */
export const ciOf = (runs: ReadonlyArray<CheckRun>): Ci => {
  const latest = new Map<string, CheckRun>();
  for (const run of runs) if ((latest.get(run.name)?.id ?? -1) < run.id) latest.set(run.name, run);
  const now = [...latest.values()];
  if (now.length === 0) return { _tag: "None" };
  const failed = now.filter((r) => r.status === "completed" && !FINE.has(r.conclusion ?? ""));
  if (failed.length) return { _tag: "Red", failed };
  const pending = now.filter((r) => r.status !== "completed");
  return pending.length ? { _tag: "Pending", names: pending.map((r) => r.name) } : { _tag: "Green" };
};

/** The most of a failed job's log a fixer is handed: its end, where the error is. */
const LOG_LINES = 120;
const MAX_TEXT = 12_000;

/** The failed steps' log of one workflow job, from `gh`, cut to its end. Never throws: a log it cannot read says why. */
const logOf = (root: string, repo: Repo, run: CheckRun): string => {
  if (run.app !== "github-actions") return `(${run.name} is not a GitHub Actions job: open it on the PR to see why it failed)`;
  const done = spawnSync("gh", ["run", "view", "--job", String(run.id), "--log-failed", "-R", repoText(repo)], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (done.status !== 0) return `(could not read the log: ${(done.stderr || "").trim().split("\n").at(-1) ?? "gh failed"})`;
  return done.stdout.trimEnd().split("\n").slice(-LOG_LINES).join("\n");
};

/** What a fixer reads about a red CI: each failed job, its conclusion and the end of its log. */
export const redText = (root: string, repo: Repo, failed: ReadonlyArray<CheckRun>): string => {
  const text = failed.map((run) => `## ${run.name}: ${run.conclusion ?? "failed"}\n${logOf(root, repo, run)}`).join("\n\n");
  return text.length > MAX_TEXT ? `…${text.slice(-MAX_TEXT)}` : text;
};
