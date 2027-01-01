/**
 * `cirak share`: puts a lane's saved commits on its branch on GitHub, and opens no PR, so a teammate can continue from
 * them. Only the owner runs it (./guard.ts refuses it to an agent). Nobody has reviewed these commits, and a push cannot
 * be taken back, so each refusal comes before it and nothing here changes the lane.
 */
import { Effect } from "effect";
import { runCheck, waitFor } from "./check.ts";
import { Forge, type ForgeError } from "./forge.ts";
import { type Lane, start } from "./lane.ts";
import { baseFor, pushTo, savedOf, toPublish } from "./local.ts";
import { rulesOf } from "./config.ts";
import { Store, StoreError } from "./store.ts";
import { type NotOurs, stillOurs } from "./takeover.ts";
import { baseOf, branchOf, type Target } from "./work.ts";

/**
 * Why a lane at this step has nothing to share yet, or null when it has. Before the first build or settled tests, the
 * saved ref may hold a rule-change commit, which is not the lane's work. While the first tests are open, a redo replaces
 * their commit. After a push of either, the lane's own later push would be refused. Pure.
 */
const tooEarly = (lane: Lane): string | null => {
  const at = lane._tag === "Parked" ? lane.from : lane;
  switch (at._tag) {
    case "Triage":
    case "AwaitAnswer":
    case "Plan":
    case "AwaitPlanOk":
    case "Exam":
    case "ExamReview":
    case "AwaitExamOk":
    case "ExamMerge":
      return NOTHING_SAVED;
    case "Build":
      return at.task === 0 && at.brief.tests === null ? NOTHING_SAVED : null;
    case "Tests":
      return TESTS_OPEN;
    case "AwaitTestsOk":
      return at.fixing === null ? TESTS_OPEN : null;
    default:
      return null;
  }
};

const NOTHING_SAVED = "no build or settled tests are saved on its lane yet";
const TESTS_OPEN = "its first tests are not settled yet, and a redo would replace them. Settle the tests first";

/**
 * Shares the lane's saved commits. `publicOk` is `--public`: without it, a repo that anyone can read, or one GitHub does
 * not say this about, gets a warning with the command to run, and nothing is pushed. The secret check runs on every
 * commit the push would publish, since a later commit that removes a secret does not hide it. Who has the issue is read
 * first, and again right before the push. Every refusal is a failure whose `message` is one line.
 */
export const share = (
  t: Target,
  publicOk: boolean,
): Effect.Effect<{ readonly pushed: boolean; readonly said: string }, StoreError | ForgeError | NotOurs, Store | Forge> =>
  Effect.gen(function* () {
    const refuse = (why: string) => Effect.fail(new StoreError({ why: `did not share the work on issue #${t.issue}: ${why}`.replace(/\s+/g, " ") }));
    const orRefuse = <A>(f: () => A) =>
      Effect.try({ try: f, catch: (e) => (e instanceof Error ? e.message : String(e)) }).pipe(Effect.catch(refuse));

    yield* stillOurs(t);

    const store = yield* Store;
    const rules = rulesOf(t.config);
    const { lane, events } = yield* store.read(t.repo, t.issue, rules);
    if (lane._tag === "Done" || (lane._tag === "Closed" && !lane.keepIssue)) return yield* refuse(`its lane has ended for good (${lane._tag})`);
    // A closed lane's own step is the one it was closed at.
    const last = lane._tag === "Closed" ? (yield* store.trail(t.repo, t.issue, rules)).findLast((l) => l._tag !== "Closed") : lane;
    const sha = yield* orRefuse(() => savedOf(t.root, t.issue));
    if (sha === null) return yield* refuse("its lane has no saved commits on this machine yet");
    const early = tooEarly(last ?? start);
    if (early !== null) return yield* refuse(early);
    const branch = branchOf(t, events);
    const { commits, diverged } = yield* orRefuse(() => toPublish(t.root, t.issue, branch, sha, baseFor(t.issue, baseOf(events))));
    if (commits.length === 0) return yield* refuse("the lane has no saved commits that GitHub does not have already");
    if (diverged) return yield* refuse(`${branch} on GitHub has commits that this lane does not, and code never overwrites them`);

    const secrets = t.config.checks.filter(({ name, run }) => [name, ...run].some((word) => /gitleaks/i.test(word)));
    if (secrets.length === 0)
      return yield* refuse("no check in .cirak.toml has gitleaks in its name or command, so nothing would look for secrets in it. Add one on the default branch first");

    const forge = yield* Forge;
    const open = forge.isPublic ? yield* forge.isPublic(t.repo).pipe(Effect.orElseSucceed(() => null)) : null;
    if (open !== false && !publicOk)
      return {
        pushed: false,
        said: `Nothing is pushed yet. ${open ? "This repo is public" : "GitHub did not say whether this repo is public"}: anyone could read these ${commits.length} unreviewed commits on ${branch}, and a push cannot be taken back. To share them all the same: cirak share --issue ${t.issue} --public`,
      };

    for (const commit of commits)
      for (const check of secrets) {
        const ran = yield* waitFor((stop) => runCheck(t.root, commit, check, t.config, stop));
        const at = commit.slice(0, 7);
        // Its output stays out of the message: it may hold the secret.
        if (ran._tag === "Failed")
          return yield* refuse(`the secret check ${check.name} fails at commit ${at}. A push publishes every commit, so one that removes the secret later does not help`);
        if (ran._tag === "Broken") return yield* refuse(`the secret check ${check.name} could not run at commit ${at}: ${ran.why.split("\n")[0]}`);
      }

    // The checks take a while, and someone may have taken the issue meanwhile.
    yield* stillOurs(t);
    yield* orRefuse(() => pushTo(t.root, branch, sha));
    return {
      pushed: true,
      said: `Pushed ${commits.length === 1 ? "1 commit" : `${commits.length} commits`} to ${branch}, with no PR. Whoever starts a lane on issue #${t.issue} next can continue from there.`,
    };
  });
