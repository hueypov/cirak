/**
 * "Ready to merge" as a value that can only exist with its proof. Ship merges only a `ReadyToMerge`, and the only way
 * to make one is `readyToMerge`, which checks the proof: the PR is still at the commit checks and review passed, the
 * review passed every done-when line at its current version (or the owner took the work as it is), the checks there are
 * green (no check is not green), the head was tested on main as main is now (tea's second brand, `OnMain`: a merge
 * never lands a head not tested with what landed on main since), and the PR goes into the lane's own base on GitHub.
 * "Main" here is the lane's base, when it builds on another branch. A summary word ("passed") is never trusted.
 */
import type { Ci } from "./ci.ts";
import type { Criteria, Judged } from "./criteria.ts";

declare const proven: unique symbol;

export type ReadyToMerge = { readonly pr: number; readonly sha: string; readonly [proven]: true };

/** Where a PR goes, and where its lane may merge. */
export type Landing = {
  /** The branch the PR goes into on GitHub now. Null: the forge did not say. */
  readonly goesInto: string | null;
  /** The branch the lane builds on. Null only beside a null `goesInto`: the default branch, with no name to compare. */
  readonly base: string | null;
};

/** Why the PR may not merge where it goes, or null when that is the lane's base. Pure. */
export const wrongBranch = ({ goesInto, base }: Landing): string | null => {
  if (goesInto === base) return null;
  const own = `${base ?? "the default branch"}, which this lane builds on`;
  return goesInto === null ? `GitHub did not say whether the PR goes into ${own}` : `the PR goes into ${goesInto}, not into ${own}`;
};

/** What the proof is read from: the lane at Ship, and the PR on GitHub now. */
export type Proof = Landing & {
  readonly pr: number;
  /** The commit the checks and the review passed. */
  readonly sha: string;
  readonly criteria: Criteria;
  readonly judged: ReadonlyArray<Judged>;
  /** The owner took the work at `sha` as it is: the done-when rows are not asked for. Every other rule is. */
  readonly asIs?: boolean;
  /** The PR's head on GitHub now. */
  readonly head: string;
  /** The joined verdict at `head`. None: no check ran there, which is refused. */
  readonly ci: Ci["_tag"];
  /** The main `head` was tested on (its merge base with main), and main's tip now: tea's `Main`. They must be one commit. */
  readonly tested: string;
  readonly tip: string;
};

type Readiness = { readonly ready: ReadyToMerge } | { readonly not: ReadonlyArray<string> };

/** The rules every merge keeps: the lane's own base, the reviewed head, main as tested, CI. */
const ruleBreaks = (proof: Omit<Proof, "criteria" | "judged">): Array<string> => {
  const not: Array<string> = [];
  const wrong = wrongBranch(proof);
  if (wrong !== null) not.push(wrong);
  if (proof.head !== proof.sha) not.push(`the PR is at ${proof.head.slice(0, 7)}, not the reviewed ${proof.sha.slice(0, 7)}`);
  if (proof.tested !== proof.tip)
    not.push(`${proof.base ?? "main"} moved to ${proof.tip.slice(0, 7)} after the head was tested on ${proof.tested.slice(0, 7)}`);
  if (proof.ci === "Red" || proof.ci === "Pending") not.push(`GitHub's CI is ${proof.ci === "Red" ? "red" : "still running"}`);
  else if (proof.ci !== "Green") not.push("no check passed at this head");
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
  for (const c of proof.asIs ? [] : proof.criteria) {
    const passed = proof.judged.find((j) => j.id === c.id);
    if (!passed) not.push(`no passing review row for ${c.id}`);
    else if (passed.version !== c.version) not.push(`${c.id} passed at v${passed.version}, but it is v${c.version} now`);
  }
  return answerOf(proof.pr, proof.sha, not);
};

/**
 * The rule changes' PR, ready to merge (tea: `exam_merge`): it goes into the lane's base, its head is the one the owner
 * said yes to, was tested on main as main is now, and its checks there are green. The owner's yes is the lane's own step. Pure.
 */
export const readyRules = (proof: Omit<Proof, "criteria" | "judged">): Readiness => answerOf(proof.pr, proof.sha, ruleBreaks(proof));
