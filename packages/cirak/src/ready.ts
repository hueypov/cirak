/**
 * "Ready to merge" as a value that can only exist with its proof. Ship merges only a `ReadyToMerge`, and the only way
 * to make one is `readyToMerge`, which checks the proof: the PR is still at the commit checks and review passed, and
 * the review passed every done-when line at its current version, GitHub's CI there is green (a head with no checks
 * never merges, as in tea), and the head was tested on main as main is now (tea's second brand, `OnMain`: a straight merge never lands a head
 * that was not tested with what landed on main since). A summary word ("passed") is never trusted.
 */
import type { Ci } from "./ci.ts";
import type { Criteria, Judged } from "./criteria.ts";

declare const proven: unique symbol;

export type ReadyToMerge = { readonly pr: number; readonly sha: string; readonly [proven]: true };

/** What the proof is read from: the lane at Ship, and the PR's head now. */
export type Proof = {
  readonly pr: number;
  /** The commit the checks and the review passed. */
  readonly sha: string;
  readonly criteria: Criteria;
  readonly judged: ReadonlyArray<Judged>;
  /** The PR's head on GitHub now. */
  readonly head: string;
  /** GitHub's CI at `head`: it must be green. No checks at all (`None`) is not green. */
  readonly ci: Ci["_tag"];
  /** The main `head` was tested on (its merge base with main), and main's tip now: tea's `Main`. They must be one commit. */
  readonly tested: string;
  readonly tip: string;
};

/** Why a head with no GitHub checks (`Ci` "None") is not ready: asks the owner to run setup-cirak or add a workflow. */
export const NO_CHECKS = "GitHub runs no checks on this head: run setup-cirak to add workflows, or add one that runs on pull requests";

type Readiness = { readonly ready: ReadyToMerge } | { readonly not: ReadonlyArray<string> };

/** The rules every merge keeps: the reviewed head, main as tested, CI. */
const ruleBreaks = (proof: Omit<Proof, "criteria" | "judged">): Array<string> => {
  const not: Array<string> = [];
  if (proof.head !== proof.sha) not.push(`the PR is at ${proof.head.slice(0, 7)}, not the reviewed ${proof.sha.slice(0, 7)}`);
  if (proof.tested !== proof.tip)
    not.push(`main moved to ${proof.tip.slice(0, 7)} after the head was tested on ${proof.tested.slice(0, 7)}`);
  if (proof.ci === "Red" || proof.ci === "Pending") not.push(`GitHub's CI is ${proof.ci === "Red" ? "red" : "still running"}`);
  if (proof.ci === "None") not.push(NO_CHECKS);
  return not;
};

const answerOf = (pr: number, sha: string, not: ReadonlyArray<string>): Readiness =>
  not.length ? { not } : { ready: { pr, sha } as ReadyToMerge };

/**
 * A `ReadyToMerge`, or every reason there is none. A lane with no done-when line has nothing to prove, so it is never
 * ready (tea: ship/ready.ts, `criteria` is a NonEmptyArray). Pure.
 */
export const readyToMerge = (proof: Proof): Readiness => {
  const not = ruleBreaks(proof);
  if (proof.criteria.length === 0) not.push("the lane has no done-when line to prove");
  for (const c of proof.criteria) {
    const passed = proof.judged.find((j) => j.id === c.id);
    if (!passed) not.push(`no passing review row for ${c.id}`);
    else if (passed.version !== c.version) not.push(`${c.id} passed at v${passed.version}, but it is v${c.version} now`);
  }
  return answerOf(proof.pr, proof.sha, not);
};

/**
 * The rule changes' PR, ready to merge (tea: `exam_merge`): its head is the one the owner said yes to, was tested on
 * main as main is now, and GitHub's CI there is green: a head with no checks is refused here too, as in tea. The
 * owner's yes is the lane's own step. Pure.
 */
export const readyRules = (proof: Omit<Proof, "criteria" | "judged">): Readiness => answerOf(proof.pr, proof.sha, ruleBreaks(proof));
