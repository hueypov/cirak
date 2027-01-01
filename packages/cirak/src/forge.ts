/**
 * The forge: everything çırak reads from or writes to GitHub, behind one service, so the lane code never names a route
 * and a test swaps in a fake.
 */
import type { CheckRun, GithubContext, GithubEvidence } from "./ci.ts";
import type { Review } from "./codeowners.ts";
import { execFileSync } from "node:child_process";
import { SettingGroup } from "@kalfa/config";
import * as GitHub from "@kalfa/github";
import * as GitHubLive from "@kalfa/github/live";
import * as GitHubSettings from "@kalfa/github/Settings";
import { NodeServices } from "@effect/platform-node";
import { Context, Effect, Layer, Redacted, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import type { ReadyToMerge } from "./ready.ts";

export type Repo = { readonly owner: string; readonly name: string };
export const repoText = (repo: Repo) => `${repo.owner}/${repo.name}`;

/** One issue in a list: enough to tell if another is the same. */
export type IssueLine = { readonly number: number; readonly title: string; readonly open: boolean };

/** One open issue, with what tells who works on it. */
export type OpenIssue = {
  readonly number: number;
  readonly title: string;
  readonly labels: ReadonlyArray<string>;
  readonly assignees: ReadonlyArray<string>;
  /** GitHub's `updated_at`, as sent (ISO 8601). */
  readonly changed: string;
};
export type OpenPr = {
  readonly number: number;
  readonly url: string;
  readonly branch: string;
  /** Whether the head branch is in this repo, not in a fork. */
  readonly own: boolean;
};

export type IssueComment = {
  /** The author's login; null when GitHub no longer has the account. */
  readonly login: string | null;
  /** GitHub's `author_association`, as sent: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE, … */
  readonly association: string;
  /** When it was posted, as GitHub sends it (ISO 8601). */
  readonly at: string;
  readonly body: string;
};
export type IssueInfo = {
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly open: boolean;
  /** Every comment, oldest first, çırak's own included; the prompts leave those out. Missing: none. */
  readonly comments?: ReadonlyArray<IssueComment>;
};
export type PrInfo = {
  readonly url: string;
  readonly head: string;
  readonly branch: string;
  readonly state: "open" | "closed" | "merged";
  /** The merge's commit, once merged. */
  readonly merged: string | null;
  /** The branch the PR goes into now. Missing: the forge did not say. */
  readonly base?: string;
};

export class ForgeError extends Schema.TaggedError<ForgeError>()("ForgeError", {
  operation: Schema.String,
  why: Schema.String,
}) {
  override get message() {
    return this.why;
  }
}

export type CheckStatus = {
  readonly context: "cirak/checks";
  readonly state: "success" | "failure";
  readonly description: string;
};

export interface LocalCiForge {
  readonly githubChecks: (repo: Repo, pr: number, sha: string) => Effect.Effect<GithubEvidence, ForgeError>;
  readonly postStatus: (repo: Repo, sha: string, status: CheckStatus) => Effect.Effect<void, ForgeError>;
}

/** What the rule changes' PR needs once the owner changes the list it was opened with. */
export interface RulesPrForge {
  /** Closes PR `pr` without merging it. */
  readonly closePr: (repo: Repo, pr: number) => Effect.Effect<void, ForgeError>;
  /** Replaces PR `pr`'s text. */
  readonly editPr: (repo: Repo, pr: number, body: string) => Effect.Effect<void, ForgeError>;
}

/** Who an issue is assigned to on GitHub: the claim on it. */
export interface AssigneeForge {
  /** The logins assigned to issue `n` now. */
  readonly assignees: (repo: Repo, n: number) => Effect.Effect<ReadonlyArray<string>, ForgeError>;
  /** Adds `login`, keeping everyone else. GitHub may ignore it without an error, so callers read back. */
  readonly assign: (repo: Repo, n: number, login: string) => Effect.Effect<void, ForgeError>;
  /** Removes these logins only. One that is not assigned changes nothing. */
  readonly unassign: (repo: Repo, n: number, logins: ReadonlyArray<string>) => Effect.Effect<void, ForgeError>;
}

/** How an issue stands: what a stop after a take-over says about it. */
export type IssueEnd = {
  readonly open: boolean;
  /** The number of a merged PR that closes the issue, or null when there is none. */
  readonly merged: number | null;
};

export interface IssueEndForge {
  readonly issueEnd: (repo: Repo, n: number) => Effect.Effect<IssueEnd, ForgeError>;
}

/** The repo's open work, whoever does it. Each fails if any page fails: never a partial list. */
export interface TeamForge {
  /** Every open issue. Pull requests are left out. */
  readonly openIssues: (repo: Repo) => Effect.Effect<ReadonlyArray<OpenIssue>, ForgeError>;
  readonly openPrs: (repo: Repo) => Effect.Effect<ReadonlyArray<OpenPr>, ForgeError>;
}

/** What a start reads to find earlier lanes' work, and what sharing asks first. */
export interface BranchForge {
  /** Every branch in the repo itself. Fails if any page fails. */
  readonly branches: (repo: Repo) => Effect.Effect<ReadonlyArray<{ readonly name: string; readonly sha: string }>, ForgeError>;
  /** Whether anyone can read the repo. A forge without it: treated as public. */
  readonly isPublic: (repo: Repo) => Effect.Effect<boolean, ForgeError>;
}

/** The newest PR from a branch: what a start on that branch reads, and each step of a lane that builds on it. */
export type BasePr = {
  readonly number: number;
  readonly state: "open" | "closed" | "merged";
  /** The branch the PR goes into. */
  readonly into: string;
};

export interface BaseForge {
  /** The newest PR from the repo's own branch `head`, in any state, or null. */
  readonly newestPrFrom: (repo: Repo, head: string) => Effect.Effect<BasePr | null, ForgeError>;
  /** Points the open PR `pr` at the branch `base`. */
  readonly retargetPr: (repo: Repo, pr: number, base: string) => Effect.Effect<void, ForgeError>;
}

export class Forge extends Context.Service<
  Forge,
  Partial<LocalCiForge & RulesPrForge & AssigneeForge & TeamForge & IssueEndForge & BranchForge & BaseForge> & {
    /** The repo's name as GitHub has it now, so a renamed or moved repo keeps one lane key. */
    readonly canonical: (repo: Repo) => Effect.Effect<Repo, ForgeError>;
    readonly defaultBranch: (repo: Repo) => Effect.Effect<string, ForgeError>;
    /** Opens a PR from `head` into `base`; answers its number. */
    readonly openPr: (
      repo: Repo,
      pr: { readonly title: string; readonly head: string; readonly base: string; readonly body: string },
    ) => Effect.Effect<number, ForgeError>;
    /** The open PR from the repo's own branch `head`, or null: a retried step finds the PR it opened before. */
    readonly prFor: (repo: Repo, head: string) => Effect.Effect<number | null, ForgeError>;
    /** The issue with all its comments. Fails if any page of them does: never a partial list. */
    readonly issue: (repo: Repo, n: number) => Effect.Effect<IssueInfo, ForgeError>;
    /** The newest `max` issues, open and closed, newest first. Pull requests are left out. */
    readonly issues: (repo: Repo, max: number) => Effect.Effect<ReadonlyArray<IssueLine>, ForgeError>;
    /** Posts a comment on issue or PR `n`; answers where the comment lives. */
    readonly comment: (repo: Repo, n: number, body: string) => Effect.Effect<{ readonly url: string }, ForgeError>;
    /** Closes the issue as done. Closing one that is already closed changes nothing. */
    /** `why`: GitHub's close reason; "completed" when merged, "not_planned" when the owner closes the lane. */
    readonly closeIssue: (repo: Repo, n: number, why: "completed" | "not_planned") => Effect.Effect<void, ForgeError>;
    /** Puts `label` on the issue and takes every other label with the same prefix off. */
    readonly setLabel: (repo: Repo, n: number, label: string, prefix: string) => Effect.Effect<void, ForgeError>;
    readonly pr: (repo: Repo, pr: number) => Effect.Effect<PrInfo, ForgeError>;
    /** The GitHub login çırak runs as: the owner's own. */
    readonly login: () => Effect.Effect<string, ForgeError>;
    /** Every review on PR `pr`: who, what they said, and at which commit. */
    readonly reviews: (repo: Repo, pr: number) => Effect.Effect<ReadonlyArray<Review>, ForgeError>;
    /** Every check run on commit `sha`: GitHub's CI there. */
    readonly checkRuns: (repo: Repo, sha: string) => Effect.Effect<ReadonlyArray<CheckRun>, ForgeError>;
    /** Merges a PR proven ready, only if its head is still the proven commit; answers the merge commit. */
    readonly merge: (repo: Repo, ready: ReadyToMerge, method: "merge" | "squash" | "rebase") => Effect.Effect<string, ForgeError>;
  }
>()("cirak/Forge") {}

const GetRepo = GitHub.route("GET /repos/{owner}/{repo}", {
  success: Schema.Struct({ full_name: Schema.String, default_branch: Schema.String }),
});
const GetVisibility = GitHub.route("GET /repos/{owner}/{repo}", {
  success: Schema.Struct({ private: Schema.Boolean }),
});
const ListBranches = GitHub.route("GET /repos/{owner}/{repo}/branches", {
  query: { per_page: Schema.Int, page: Schema.Int },
  success: Schema.Array(Schema.Struct({ name: Schema.String, commit: Schema.Struct({ sha: Schema.String }) })),
});
const CreatePull = GitHub.route("POST /repos/{owner}/{repo}/pulls", {
  payload: Schema.Struct({ title: Schema.String, head: Schema.String, base: Schema.String, body: Schema.String }),
  success: Schema.Struct({ number: Schema.Int }),
});
const ListPulls = GitHub.route("GET /repos/{owner}/{repo}/pulls", {
  query: { head: Schema.String, state: Schema.Literal("open") },
  success: Schema.Array(Schema.Struct({ number: Schema.Int })),
});
const NewestPull = GitHub.route("GET /repos/{owner}/{repo}/pulls", {
  query: {
    head: Schema.String,
    state: Schema.Literal("all"),
    sort: Schema.Literal("created"),
    direction: Schema.Literal("desc"),
    per_page: Schema.Int,
  },
  success: Schema.Array(
    Schema.Struct({
      number: Schema.Int,
      state: Schema.Literals(["open", "closed"]),
      merged_at: Schema.NullOr(Schema.String),
      base: Schema.Struct({ ref: Schema.String }),
    }),
  ),
});
const ListOpenPulls = GitHub.route("GET /repos/{owner}/{repo}/pulls", {
  query: { state: Schema.Literal("open"), per_page: Schema.Int, page: Schema.Int },
  success: Schema.Array(
    Schema.Struct({
      number: Schema.Int,
      html_url: Schema.String,
      // `repo` is null once the fork it came from is deleted.
      head: Schema.Struct({ ref: Schema.String, repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })) }),
      base: Schema.Struct({ repo: Schema.Struct({ full_name: Schema.String }) }),
    }),
  ),
});
const GetUser = GitHub.route("GET /user", { success: Schema.Struct({ login: Schema.String }) });
const ListReviews = GitHub.route("GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews", {
  query: { per_page: Schema.Int },
  success: Schema.Array(
    Schema.Struct({ user: Schema.NullOr(Schema.Struct({ login: Schema.String })), state: Schema.String, commit_id: Schema.NullOr(Schema.String) }),
  ),
});
const ListCheckRuns = GitHub.route("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", {
  query: { per_page: Schema.Int },
  success: Schema.Struct({
    check_runs: Schema.Array(
      Schema.Struct({
        id: Schema.Int,
        name: Schema.String,
        status: Schema.Literals(["queued", "in_progress", "completed", "waiting", "requested", "pending"]),
        conclusion: Schema.NullOr(
          Schema.Literals(["success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required"]),
        ),
        app: Schema.NullOr(Schema.Struct({ slug: Schema.optionalKey(Schema.String) })),
      }),
    ),
  }),
});
const ListIssues = GitHub.route("GET /repos/{owner}/{repo}/issues", {
  query: { state: Schema.Literal("all"), per_page: Schema.Int, page: Schema.Int },
  success: Schema.Array(
    Schema.Struct({
      number: Schema.Int,
      title: Schema.String,
      state: Schema.String,
      pull_request: Schema.optionalKey(Schema.Unknown),
    }),
  ),
});
const ListOpenIssues = GitHub.route("GET /repos/{owner}/{repo}/issues", {
  query: { state: Schema.Literal("open"), per_page: Schema.Int, page: Schema.Int },
  success: Schema.Array(
    Schema.Struct({
      number: Schema.Int,
      title: Schema.String,
      labels: Schema.Array(Schema.Struct({ name: Schema.String })),
      assignees: Schema.Array(Schema.Struct({ login: Schema.String })),
      updated_at: Schema.String,
      pull_request: Schema.optionalKey(Schema.Unknown),
    }),
  ),
});
const GetIssue = GitHub.route("GET /repos/{owner}/{repo}/issues/{issue_number}", {
  success: Schema.Struct({
    title: Schema.String,
    body: Schema.NullOr(Schema.String),
    html_url: Schema.String,
    state: Schema.String,
  }),
});
const ListComments = GitHub.route("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", {
  query: { per_page: Schema.Int, page: Schema.Int },
  success: Schema.Array(
    Schema.Struct({
      user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
      author_association: Schema.optionalKey(
        Schema.Literals(["COLLABORATOR", "CONTRIBUTOR", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR", "MANNEQUIN", "MEMBER", "NONE", "OWNER"]),
      ),
      created_at: Schema.String,
      body: Schema.optionalKey(Schema.String),
    }),
  ),
});
const AddComment = GitHub.route("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
  payload: Schema.Struct({ body: Schema.String }),
  // An empty link would give the issue a notice that leads nowhere: refuse it, so the caller falls back to the full text.
  success: Schema.Struct({ id: Schema.Int, html_url: Schema.NonEmptyString }),
});
const CloseIssue = GitHub.route("PATCH /repos/{owner}/{repo}/issues/{issue_number}", {
  payload: Schema.Struct({ state: Schema.Literal("closed"), state_reason: Schema.Literals(["completed", "not_planned"]) }),
  success: Schema.Struct({ state: Schema.Literals(["open", "closed"]) }),
});
const GetAssignees = GitHub.route("GET /repos/{owner}/{repo}/issues/{issue_number}", {
  success: Schema.Struct({ assignees: Schema.Array(Schema.Struct({ login: Schema.String })) }),
});
const AddAssignees = GitHub.route("POST /repos/{owner}/{repo}/issues/{issue_number}/assignees", {
  payload: Schema.Struct({ assignees: Schema.Array(Schema.String) }),
  success: Schema.Struct({ number: Schema.Int }),
});
const RemoveAssignees = GitHub.route("DELETE /repos/{owner}/{repo}/issues/{issue_number}/assignees", {
  payload: Schema.Struct({ assignees: Schema.Array(Schema.String) }),
  success: Schema.Struct({ number: Schema.Int }),
});
const ListLabels = GitHub.route("GET /repos/{owner}/{repo}/issues/{issue_number}/labels", {
  success: Schema.Array(Schema.Struct({ name: Schema.String })),
});
const AddLabels = GitHub.route("POST /repos/{owner}/{repo}/issues/{issue_number}/labels", {
  payload: Schema.Struct({ labels: Schema.Array(Schema.String) }),
  success: Schema.Array(Schema.Struct({ name: Schema.String })),
});
const RemoveLabel = GitHub.route("DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}", {
  success: Schema.Array(Schema.Struct({ name: Schema.String })),
});
const GetPull = GitHub.route("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
  success: Schema.Struct({
    html_url: Schema.String,
    state: Schema.Literals(["open", "closed"]),
    merged: Schema.Boolean,
    merge_commit_sha: Schema.NullOr(Schema.String),
    head: Schema.Struct({ sha: Schema.String, ref: Schema.String }),
    base: Schema.Struct({ ref: Schema.String }),
  }),
});
const ClosePull = GitHub.route("PATCH /repos/{owner}/{repo}/pulls/{pull_number}", {
  payload: Schema.Struct({ state: Schema.Literal("closed") }),
  success: Schema.Struct({ number: Schema.Int }),
});
const EditPull = GitHub.route("PATCH /repos/{owner}/{repo}/pulls/{pull_number}", {
  payload: Schema.Struct({ body: Schema.String }),
  success: Schema.Struct({ number: Schema.Int }),
});
const RetargetPull = GitHub.route("PATCH /repos/{owner}/{repo}/pulls/{pull_number}", {
  payload: Schema.Struct({ base: Schema.String }),
  success: Schema.Struct({ number: Schema.Int }),
});
const rollupQuery = `query($owner:String!, $name:String!, $pr:Int!) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$pr) {
      headRefOid
      commits(last:1) { nodes { commit { oid statusCheckRollup {
        contexts(first:100) {
          pageInfo { hasNextPage }
          nodes {
            __typename
            ... on CheckRun { name status conclusion isRequired(pullRequestNumber:$pr) }
            ... on StatusContext { context state isRequired(pullRequestNumber:$pr) }
          }
        }
      } } } }
    }
  }
}`;

const ContextPage = Schema.Struct({
  pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
  nodes: Schema.Array(Schema.Unknown),
});
const Commit = Schema.Struct({
  oid: Schema.String,
  statusCheckRollup: Schema.NullOr(Schema.Struct({ contexts: ContextPage })),
});
const PullChecks = Schema.Struct({
  headRefOid: Schema.String,
  commits: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ commit: Commit })) }),
});
const decodeRollup = Schema.decodeUnknownSync(Schema.Struct({
  errors: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  data: Schema.Struct({ repository: Schema.Struct({ pullRequest: PullChecks }) }),
}));

const issueEndQuery = `query($owner:String!, $name:String!, $issue:Int!) {
  repository(owner:$owner, name:$name) {
    issue(number:$issue) {
      state
      closedByPullRequestsReferences(first:100, includeClosedPrs:true) { nodes { number merged } }
    }
  }
}`;
// A PR this user may not see comes as null.
const decodeIssueEnd = Schema.decodeUnknownSync(Schema.Struct({
  data: Schema.Struct({ repository: Schema.Struct({ issue: Schema.Struct({
    state: Schema.Literals(["OPEN", "CLOSED"]),
    closedByPullRequestsReferences: Schema.Struct({
      nodes: Schema.Array(Schema.NullOr(Schema.Struct({ number: Schema.Int, merged: Schema.Boolean }))),
    }),
  }) }) }),
}));

const isStatus = Schema.is(Schema.Struct({
  __typename: Schema.Literal("StatusContext"),
  context: Schema.String,
  state: Schema.Literals(["SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED"]),
  isRequired: Schema.Boolean,
}));
const isCheck = Schema.is(Schema.Struct({
  __typename: Schema.Literal("CheckRun"),
  name: Schema.String,
  status: Schema.Literals(["COMPLETED", "IN_PROGRESS", "QUEUED", "REQUESTED", "WAITING", "PENDING"]),
  conclusion: Schema.NullOr(Schema.String),
  isRequired: Schema.Boolean,
}));

const contextOf = (node: unknown): GithubContext | null => {
  if (isStatus(node)) {
    const { state, context, isRequired } = node;
    return {
      kind: "status", name: context, required: isRequired,
      state: state === "SUCCESS" ? "green" : state === "ERROR" || state === "FAILURE" ? "red" : "pending",
    };
  }
  if (!isCheck(node)) return null;
  const check = { kind: "check", name: node.name, required: node.isRequired } as const;
  if (node.status !== "COMPLETED") return { ...check, state: "pending" };
  if (node.conclusion === null) return null;
  return { ...check, state: ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(node.conclusion) ? "green" : "red" };
};

const PostStatus = GitHub.route("POST /repos/{owner}/{repo}/statuses/{sha}", {
  payload: Schema.Struct({ context: Schema.Literal("cirak/checks"), state: Schema.Literals(["success", "failure"]), description: Schema.String }),
  success: Schema.Unknown,
});
const MergePull = GitHub.route("PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge", {
  payload: Schema.Struct({ sha: Schema.String, merge_method: Schema.Literals(["merge", "squash", "rebase"]) }),
  success: Schema.Struct({ sha: Schema.String, merged: Schema.Boolean }),
});

const why = (error: GitHub.GitHubError | GitHub.RateLimited): ForgeError => {
  if (error._tag === "RateLimited") return new ForgeError({ operation: "github", why: "rate limited" });
  const reason = error.reason;
  const detail =
    reason._tag === "ClientError"
      ? `GitHub said ${reason.status}${reason.message ? `: ${reason.message}` : ""}`
      : reason._tag === "ServerError"
        ? `GitHub failed (${reason.status})`
        : reason._tag;
  return new ForgeError({ operation: error.operation, why: detail });
};

/** What GitHub's GraphQL API answers, undecoded. Rejects when it answers with an error status, or not in time. */
const graphql = async (query: string, variables: Readonly<Record<string, unknown>>): Promise<unknown> => {
  const reply = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: "Bearer " + token(), "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!reply.ok) throw new Error("GitHub returned " + reply.status);
  return reply.json();
};

const params = (repo: Repo) => ({ owner: repo.owner, repo: repo.name });

/** Every item of a list read 100 at a time, or the failure of the first page that fails. */
const everyPage = <A>(read: (page: number) => Effect.Effect<ReadonlyArray<A>, ForgeError>) =>
  Effect.gen(function* () {
    const all: Array<A> = [];
    for (let page = 1; ; page++) {
      const got = yield* read(page);
      all.push(...got);
      if (got.length < 100) return all;
    }
  });

const make = Effect.gen(function* () {
  const services = yield* Effect.context<GitHub.GitHub>();
  const run = <A>(call: Effect.Effect<A, GitHub.GitHubError | GitHub.RateLimited, GitHub.GitHub>) =>
    call.pipe(Effect.mapError(why), Effect.provide(services));

  return Forge.of({
    canonical: (repo) =>
      run(GitHub.call(GetRepo, { params: params(repo) })).pipe(
        Effect.map((r) => {
          const [owner = repo.owner, name = repo.name] = r.full_name.split("/");
          return { owner, name };
        }),
      ),
    defaultBranch: (repo) => run(GitHub.call(GetRepo, { params: params(repo) })).pipe(Effect.map((r) => r.default_branch)),
    branches: (repo) =>
      everyPage((page) => run(GitHub.call(ListBranches, { params: params(repo), query: { per_page: 100, page } }))).pipe(
        Effect.map((all) => all.map((b) => ({ name: b.name, sha: b.commit.sha }))),
      ),
    isPublic: (repo) => run(GitHub.call(GetVisibility, { params: params(repo) })).pipe(Effect.map((r) => !r.private)),
    openPr: (repo, pr) =>
      run(GitHub.call(CreatePull, { params: params(repo), payload: pr })).pipe(Effect.map((created) => created.number)),
    login: () => run(GitHub.call(GetUser, {})).pipe(Effect.map((u) => u.login)),
    reviews: (repo, pr) =>
      run(GitHub.call(ListReviews, { params: { ...params(repo), pull_number: pr }, query: { per_page: 100 } })).pipe(
        Effect.map((got) => got.map((r) => ({ login: r.user?.login ?? null, state: r.state, commit: r.commit_id }))),
      ),
    githubChecks: (repo, pr, sha) =>
      // GraphQL can return errors alongside usable failures. Keep both parts of the response.
      Effect.tryPromise({
        try: async () => {
          return decodeRollup(await graphql(rollupQuery, { ...repo, pr }));
        },
        catch: () => new ForgeError({ operation: "githubChecks", why: "Could not read GitHub checks" }),
      }).pipe(
        Effect.map(({ data, errors }): GithubEvidence => {
          const pull = data.repository.pullRequest;
          const commit = pull.commits.nodes[0]?.commit;
          if (pull.headRefOid !== sha || commit?.oid !== sha) return { contexts: [], complete: false };
          const page = commit.statusCheckRollup?.contexts;
          const nodes = page?.nodes ?? [];
          const contexts = nodes.map(contextOf).filter((c) => c !== null);
          return { contexts, complete: !errors?.length && !page?.pageInfo.hasNextPage && contexts.length === nodes.length };
        }),
      ),
    issueEnd: (repo, n) =>
      Effect.tryPromise({
        try: async () => decodeIssueEnd(await graphql(issueEndQuery, { ...repo, issue: n })).data.repository.issue,
        catch: () => new ForgeError({ operation: "issueEnd", why: "GitHub gave no usable answer" }),
      }).pipe(
        Effect.map((issue) => ({
          open: issue.state === "OPEN",
          merged: issue.closedByPullRequestsReferences.nodes.find((pr) => pr?.merged)?.number ?? null,
        })),
      ),
    postStatus: (repo, sha, payload) =>
      run(GitHub.call(PostStatus, { params: { ...params(repo), sha }, payload })).pipe(Effect.asVoid),
    checkRuns: (repo, sha) =>
      run(GitHub.call(ListCheckRuns, { params: { ...params(repo), ref: sha }, query: { per_page: 100 } })).pipe(
        Effect.map((got) => got.check_runs.map((r) => ({ id: r.id, name: r.name, status: r.status, conclusion: r.conclusion, app: r.app?.slug ?? null }))),
      ),
    prFor: (repo, head) =>
      run(GitHub.call(ListPulls, { params: params(repo), query: { head: `${repo.owner}:${head}`, state: "open" } })).pipe(
        Effect.map((open) => open[0]?.number ?? null),
      ),
    newestPrFrom: (repo, head) =>
      run(
        GitHub.call(NewestPull, {
          params: params(repo),
          query: { head: `${repo.owner}:${head}`, state: "all", sort: "created", direction: "desc", per_page: 1 },
        }),
      ).pipe(
        Effect.map(([pr]) => (pr === undefined ? null : { number: pr.number, state: pr.merged_at !== null ? ("merged" as const) : pr.state, into: pr.base.ref })),
      ),
    retargetPr: (repo, pr, base) =>
      run(GitHub.call(RetargetPull, { params: { ...params(repo), pull_number: pr }, payload: { base } })).pipe(Effect.asVoid),
    issue: (repo, n) =>
      Effect.gen(function* () {
        const at = { ...params(repo), issue_number: n };
        const issue = yield* run(GitHub.call(GetIssue, { params: at }));
        const comments: Array<IssueComment> = [];
        // GitHub lists an issue's comments oldest first.
        for (let page = 1; ; page++) {
          const got = yield* run(GitHub.call(ListComments, { params: at, query: { per_page: 100, page } }));
          // One sent without an association counts as NONE: nothing shows that its author may decide.
          for (const c of got) comments.push({ login: c.user?.login ?? null, association: c.author_association ?? "NONE", at: c.created_at, body: c.body ?? "" });
          if (got.length < 100) break;
        }
        return { title: issue.title, body: issue.body ?? "", url: issue.html_url, open: issue.state === "open", comments };
      }),
    issues: (repo, max) =>
      Effect.gen(function* () {
        const found: Array<IssueLine> = [];
        for (let page = 1; found.length < max; page++) {
          const got = yield* run(GitHub.call(ListIssues, { params: params(repo), query: { state: "all", per_page: 100, page } }));
          for (const i of got) if (i.pull_request === undefined) found.push({ number: i.number, title: i.title, open: i.state === "open" });
          if (got.length < 100) break;
        }
        return found.slice(0, max);
      }),
    openIssues: (repo) =>
      everyPage((page) => run(GitHub.call(ListOpenIssues, { params: params(repo), query: { state: "open", per_page: 100, page } }))).pipe(
        Effect.map((all) =>
          all
            .filter((i) => i.pull_request === undefined)
            .map((i) => ({
              number: i.number,
              title: i.title,
              labels: i.labels.map((l) => l.name),
              assignees: i.assignees.map((a) => a.login),
              changed: i.updated_at,
            })),
        ),
      ),
    openPrs: (repo) =>
      everyPage((page) => run(GitHub.call(ListOpenPulls, { params: params(repo), query: { state: "open", per_page: 100, page } }))).pipe(
        Effect.map((all) =>
          all.map((p) => ({
            number: p.number,
            url: p.html_url,
            branch: p.head.ref,
            own: p.head.repo?.full_name === p.base.repo.full_name,
          })),
        ),
      ),
    comment: (repo, n, body) =>
      run(GitHub.call(AddComment, { params: { ...params(repo), issue_number: n }, payload: { body } })).pipe(
        Effect.map((c) => ({ url: c.html_url })),
      ),
    closeIssue: (repo, n, why) =>
      run(
        GitHub.call(CloseIssue, {
          params: { ...params(repo), issue_number: n },
          payload: { state: "closed", state_reason: why },
        }),
      ).pipe(Effect.asVoid),
    setLabel: (repo, n, label, prefix) =>
      Effect.gen(function* () {
        const at = { ...params(repo), issue_number: n };
        const now = yield* run(GitHub.call(ListLabels, { params: at }));
        for (const old of now) {
          if (old.name.startsWith(prefix) && old.name !== label) {
            yield* run(GitHub.call(RemoveLabel, { params: { ...at, name: old.name } }));
          }
        }
        if (!now.some((l) => l.name === label)) yield* run(GitHub.call(AddLabels, { params: at, payload: { labels: [label] } }));
      }),
    assignees: (repo, n) =>
      run(GitHub.call(GetAssignees, { params: { ...params(repo), issue_number: n } })).pipe(
        Effect.map((issue) => issue.assignees.map((a) => a.login)),
      ),
    assign: (repo, n, login) =>
      run(GitHub.call(AddAssignees, { params: { ...params(repo), issue_number: n }, payload: { assignees: [login] } })).pipe(Effect.asVoid),
    unassign: (repo, n, logins) =>
      run(GitHub.call(RemoveAssignees, { params: { ...params(repo), issue_number: n }, payload: { assignees: logins } })).pipe(Effect.asVoid),
    pr: (repo, pr) =>
      run(GitHub.call(GetPull, { params: { ...params(repo), pull_number: pr } })).pipe(
        Effect.map((p) => ({
          url: p.html_url,
          head: p.head.sha,
          branch: p.head.ref,
          state: p.merged ? ("merged" as const) : p.state === "open" ? ("open" as const) : ("closed" as const),
          merged: p.merged ? p.merge_commit_sha : null,
          base: p.base.ref,
        })),
      ),
    closePr: (repo, pr) =>
      run(GitHub.call(ClosePull, { params: { ...params(repo), pull_number: pr }, payload: { state: "closed" } })).pipe(Effect.asVoid),
    editPr: (repo, pr, body) =>
      run(GitHub.call(EditPull, { params: { ...params(repo), pull_number: pr }, payload: { body } })).pipe(Effect.asVoid),
    merge: (repo, ready, method) =>
      run(GitHub.call(MergePull, { params: { ...params(repo), pull_number: ready.pr }, payload: { sha: ready.sha, merge_method: method } })).pipe(
        Effect.flatMap((m) =>
          m.merged ? Effect.succeed(m.sha) : Effect.fail(new ForgeError({ operation: "merge", why: "GitHub did not merge it" })),
        ),
      ),
  });
});

const App = SettingGroup.make("cirak", ...GitHubSettings.all);

/** The token: `GITHUB_TOKEN`, else the one `gh` is logged in with. */
const token = () => process.env.GITHUB_TOKEN ?? execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();

export const layer = Layer.effect(Forge, make).pipe(
  Layer.provide(
    Layer.unwrap(
      Effect.map(App, (settings) =>
        GitHubLive.layer({ login: new GitHub.Login.Token({ token: Redacted.make(token()) }), settings }),
      ),
    ),
  ),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(SettingGroup.layer(App, { version: "0.0.0" })),
  // Path / FileSystem for settings load: callers (and adapter tests) need not supply NodeServices themselves.
  Layer.provide(NodeServices.layer),
);
