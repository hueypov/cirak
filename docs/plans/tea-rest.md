# The rest of tea

Goal: take every useful idea left in tea-fabrika into çırak. 19 features, built in 6 parts; each part is one PR.
Ideas that are not from tea, and need research first, are in [docs/ideas.md](../ideas.md).

Model choices do not change: build stays on Opus.

## Part A: the review knows each done-when line ✅

### 18. Done-when lines keep ids and versions

- Triage's lines become `c1 v1`, `c2 v1`, … kept on the lane.
- When the owner asks for plan changes, the planner may reword a line. Code bumps its version (`c3 v2`). A new line
  gets the next id. A line can be dropped only by the owner's note.
- Every place that shows the lines shows the id: the plan, the build brief, the review, the issue comments.

### 5. Review sheet: one row per line, and code gives the verdict

- The review form becomes a sheet:
  - `rows`: one per done-when line: `{id, met, where: "path:line" | null, test: string | null, why}`.
  - `findings`: `{rule, path, line, what, why}`.
- The reviewer never says pass or fail. Code works it out: fail when any row is not met, or any finding is from a rule
  that blocks (see 7).
- Code refuses a sheet that misses a line, names an unknown id, or marks a row met with no `where`.

### 6. Rubric with standing checks

- çırak ships a default rubric, from tea's: per line, point to the lines that meet it; behavior needs a test that
  would fail without the change. Standing checks, each with an id: `tests-prove-it`, `no-silent-catch`,
  `no-guess-on-unknown`, `smallest-change`, `no-secret`.
- A repo can use its own: `.cirak/rubric.md`, read from the default branch (a PR cannot loosen it).
- Every finding names a rule id from the rubric. Code refuses an unknown id.

### 10. Proof before merge

- A `ReadyToMerge` value that can only be made from: the sheet at this head with every row met on its current
  version, no blocking finding, local checks green at this head, and GitHub CI green at this head (12).
- Ship takes only a `ReadyToMerge`. No other path merges.

## Part B: the fix loop ✅

### 9. Stall rule instead of 3 rounds

- After each check or review, code counts what is open: unmet rows, blocking findings, and 1 for red checks.
- Nothing open → ship. Open → fix again, told what is open.
- Stop and ask the owner when the count has not reached a new lowest for 2 rounds in a row.
- A safety cap stays: `[fix] rounds` becomes the most rounds ever (default 10).

### 7. Rate findings

- The owner can say "noise" or "fix" about a finding in chat: `cirak rate --issue N --finding F noise|fix`.
- Code counts ratings per rule, per repo. A rule with more noise than fix, and at least 2 noise, only advises: its
  findings show on the PR but do not fail the review.
- `cirak rules` shows each rule's count and mode.

### 8. Focused reviewers on big changes

- When the diff adds more than `[review] focus_from` lines (default 400), 3 lean reviewers run at once, each with a
  focus: correctness, tests, the repo's rules. Each still fills the whole sheet.
- Code joins them: a row is met only if all say met; findings are joined, same `path:line` and rule kept once.
- Cost: about 3× the review on those PRs only.

## Part C: triage ✅

### 1. Named "no" reasons

- Triage's "no" names one rule by id: `already_fixed`, `target_removed`, `duplicate`, `replaced`, `settled_no`,
  `not_work`. Each has a fixed opening for its reason ("superseded: already fixed on main").
- `duplicate` keeps `duplicateOf` and its check.

### 2. Triage can ask the owner

- A third answer: `ask: <question>`. The lane waits on the owner (new step `AwaitAnswer`). The question goes on the
  issue as a comment.
- The owner answers in chat; `cirak answer --issue N --text …` posts it on the issue and runs triage again with it.

## Part D: the flow ✅

Built as planned, with these changes:
- Take-over is `cirak operator --issue N --take-over` (the chat starts the new operator there), not a `next` flag.
- 17's comment numbers were dropped: each event is kept once (the ledger refuses a stale write), and it posts its one
  comment then, so a retry never posts the same event twice.
- 13: a lane whose PR was opened before this change skips Publish. A builder's copy must be the project's own
  worktree (`cirak workspace`), since nothing is pushed.
- 12: one `next` watches CI for up to 8 minutes, every 20 seconds, then answers `mover: "wait"`. A repo with workflows
  but no check run on the PR after 2 minutes runs none on PRs, and is treated as having no CI. CI also goes into the
  merge proof.
- 11: owners who are the GitHub login çırak runs as are left out, so a repo where the owner owns `*` never waits on it.

### 16. Lane lock

- `cirak next` takes a lock on the issue, held by the operator's id (the chat makes one and puts it in the operator's
  prompt). A second operator is refused: "issue #N is run by another operator".
- The owner can take it over: `cirak next --take-over`.

### 17. Safe retries

- Before opening a PR, code looks for an open PR from the lane's branch and uses it.
- Each issue comment carries the event's number; a retry that finds it does not post again.

### 13. Review before the PR

- The build's commits stay local, at `refs/cirak/lane/<issue>`. Checks, review, catch-up and fixes all work on that
  ref. A fix updates the ref; nothing is pushed.
- When the sheet passes (10), a new code step `Publish` pushes the branch and opens the PR (with 17).
- Then CI (12), then merge.
- Risk: unpushed work lives only on this Mac until review passes. The worktrees are kept until the lane ends.

### 12. Wait for GitHub CI

- At Ship, code reads the check runs at the PR's head. Running → `next` answers "waiting on CI" and the operator runs
  it again later. Red → a fix round with the failed job's last lines (`gh run view --log-failed`). Green → merge.
- A repo with no GitHub checks skips it.

### 11. CODEOWNERS

- Code reads `.github/CODEOWNERS` from the default branch and matches the changed files.
- If any match, Ship asks the owner first, naming the files and their owners: GitHub needs their approval, and no
  agent ever approves.

## Part E: tests and rules ✅

Built, with these changes:
- 3: the test check is the one `[checks] tests` names, else the only check whose name says "test"; with none, there
  is no tests step. Only the test check must fail at the tests' commit: in a typed repo the other checks cannot pass
  against code that does not exist yet. The writer runs on the builder's model. Two weak tries park the lane.
- 15: advice only, as tea runs it (its `mutation.yaml` never blocks a merge). Stryker cannot cap mutants, so it caps
  lines: 60 added lines (`[mutation] lines`), sampled with the issue number as seed, about 150 mutants. On by
  default; it runs only on TS/JS lines in a package with vitest. Up to 25 survivors go to the reviewer and into the
  PR text; none starts a fix round. A Stryker run that breaks is logged and skipped.
- 19 and 11 share one ask before merge, `MergeAsked`, with every reason listed.
- 4: a hook in the copy's `.claude/settings.json` does not load (the child's session starts in the project folder).
  The guard is git's: each agent copy gets a push URL that fails, in its own per-worktree config. Writing outside
  the copy is not walled off; the brief forbids it and review sees the lane.

### 3. Tests first

- After the plan is approved, a new agent step `Tests`: a test writer (T3 child, like build) writes the tests the
  plan names, and commits. It changes no source file.
- Code checks it: the test check must fail at that commit, and every other check must pass (it must compile and lint).
  A test that already passes is sent back ("already passes": too weak, or the change is done).
- The builder starts from the test commit. It may not change those tests unless it lists that as a deviation; code
  refuses a `built` that changes them silently.
- A plan with `noTestsWhy` skips the step.

### 15. Mutation step (TS repos)

- `[mutation]` in `.cirak.toml`: on for repos with vitest, off otherwise.
- After the checks pass, code runs StrykerJS on the lines the build added, at most 150 mutants, with the same seed
  each time. It skips mutants inside error and log text (tea's ignorer).
- Every survivor is a mutant no test caught. Survivors → a fix round whose brief says: add tests that catch these,
  change no source.
- No agent decides what to mutate.

### 19. Rule changes need the owner's yes

- Files that judge the work: AGENTS.md, CLAUDE.md, `.cirak.toml`, `.cirak/rubric.md`, Stryker settings, CI workflows.
  A repo can add paths: `[exam] paths`.
- A PR that changes one, or adds a `Stryker disable` comment, waits on the owner before Ship, naming the lines.

### 4. Builder guard

- The builder may write only in its own copy, and may not push or change git settings.
- Needs research: how a T3 child can take a hook. Options: a `PreToolUse` hook in the copy's `.claude/settings.json`;
  a git `pre-push` hook in the copy that refuses every push; macOS sandbox.

## Part F: the overview ✅

Built as planned. It reads raw events, not folded lanes, since each repo folds with its own settings.
"Off model" compares runs with the steps' models in the folder where it runs.

### 14. `cirak report`

- Across all lanes on the ledger: cost per step and per lane, fix rounds, stalls, findings by rule with their ratings,
  and how often each step went to its backup model. JSON, for the chat to summarize.

## Order

A (review data) → B (loop) → C (triage) → D (flow) → E (tests and rules) → F (report). Each part is one PR with its
tests, then one real lane before the next part.

## Unresolved questions

- None for Part E.

Settled by the owner: stall cap 10 rounds; advise when noise > fix and ≥ 2 noise; focused reviewers from 400 added
lines; tests first unless the plan says `noTestsWhy`.
