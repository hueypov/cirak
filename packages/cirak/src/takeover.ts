/**
 * Whether someone else has taken a lane's issue over. The assignees on GitHub decide it, never a comment. The lane's
 * person is the GitHub user signed in on this machine.
 *
 *   taken       only other people are assigned
 *   not taken   its person is assigned, alone or beside someone else, or nobody is
 *
 * A command that would move a taken lane fails with `NotOurs`, and so does one that cannot read who has the issue. It is
 * never an event: the lane stays at its step, and the same command goes on once the issue is its person's again.
 */
import { Effect, Schema } from "effect";
import { Forge, ForgeError, type Repo } from "./forge.ts";

/** A lane may not go on: someone else has its issue, or GitHub did not say who has it. `why` is the one line shown. */
export class NotOurs extends Schema.TaggedError<NotOurs>()("NotOurs", { why: Schema.String }) {
  override get message() {
    return this.why;
  }
}

type Issue = { readonly repo: Repo; readonly issue: number };

/** GitHub logins are the same in any case. */
export const sameLogin = (a: string) => (b: string) => a.toLowerCase() === b.toLowerCase();

export const namesOf = (logins: ReadonlyArray<string>) => logins.map((login) => `@${login}`).join(" and ");

/** Who has the issue on GitHub now, and whether that means someone else took it. A forge with no assignees: nobody. */
export const holdersOf = ({ repo, issue }: Issue): Effect.Effect<{ readonly assigned: ReadonlyArray<string>; readonly taken: boolean }, ForgeError, Forge> =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const assigned = forge.assignees ? yield* forge.assignees(repo, issue) : [];
    return { assigned, taken: assigned.length > 0 && !assigned.some(sameLogin(yield* forge.login())) };
  });

const refusal = (what: string, why: string) => new NotOurs({ why: `did not ${what}: ${why}`.replace(/\s+/g, " ") });

/** As `holdersOf`, for a command that may not go on without knowing: refused with GitHub's reason. `what`: what it did not do. */
export const mustRead = (t: Issue, what: string) =>
  holdersOf(t).pipe(Effect.mapError((e) => refusal(what, `could not read who has the issue on GitHub: ${e.why}. Try again later`)));

/** How a taken issue stands, and what its former person can do. The command to take it back is only for one still open. */
const standing = ({ repo, issue }: Issue, assigned: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const forge = yield* Forge;
    const rest = "Your saved work stays on this machine. Pick another open issue.";
    const unread = (why: string) => `. Its state on GitHub could not be read: ${why}. ${rest}`;
    if (!forge.issueEnd) return unread("this GitHub service cannot say it");
    const end = yield* forge.issueEnd(repo, issue).pipe(Effect.result);
    if (end._tag === "Failure") return unread(end.failure.why);
    const { open, merged } = end.success;
    if (merged !== null) return `, and its work is already merged in PR #${merged}. ${rest}`;
    if (!open) return `, and is already closed. ${rest}`;
    // `--take-over`: the lane's earlier operator may still hold it on this machine, which would refuse the command.
    return `, and is still open. ${rest} Only if you want to take it back: cirak operator --issue ${issue} --take-issue ${assigned.join(",")} --take-over`;
  });

/** Refused once someone else has the issue, or when GitHub does not say who has it. */
export const stillOurs = (t: Issue): Effect.Effect<void, NotOurs, Forge> =>
  Effect.gen(function* () {
    const what = `go on with issue #${t.issue}`;
    const { assigned, taken } = yield* mustRead(t, what);
    if (taken) return yield* refusal(what, `it now belongs to ${namesOf(assigned)} on GitHub${yield* standing(t, assigned)}`);
  });

/** Runs a write to GitHub that follows a kept event, unless someone else has the issue. An unreadable list does not stop it. */
export const unlessTaken = <E, R>(t: Issue, write: (assigned: ReadonlyArray<string>) => Effect.Effect<void, E, R>) =>
  holdersOf(t).pipe(
    Effect.orElseSucceed(() => ({ assigned: [], taken: false })),
    Effect.flatMap(({ assigned, taken }) => (taken ? Effect.void : write(assigned))),
  );

/** The last line of a parked lane's comment, for teammates: how to take the issue over from the people assigned now. */
export const takeOverLine = (issue: number, assigned: ReadonlyArray<string>) =>
  `Someone else can take this issue over with \`cirak operator --issue ${issue}${assigned.length > 0 ? ` --take-issue ${assigned.join(",")}` : ""}\`.`;
