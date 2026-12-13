# Tea audit: çırak's 19 features against tea-fabrika's code

Checked against tea-fabrika at `17ece7ecf`, mostly `frozen/packages/pipeline/src` (tea's running pipeline).
Before this, the 19 were built from the plan, not from tea's code; this is the first side-by-side.

| # | Feature | Tea | çırak | Gap |
|---|---|---|---|---|
| 1 | Named "no" | 7 rules, each with an example; `needsCode` rules need proof in the ticket; **4 "still yes" rules** (looks done ≠ done, not now ≠ no, …) | 6 rules, no examples, no still-yes | Add still-yes rules and examples. Small. |
| 2 | Triage asks | Ruling = question **plus ≥ 2 options**; "a question the plan can carry with a lean is a plan, not a ruling" | Question only | Add options and the lean rule. Small. |
| 18 | Criteria ids | Same ids and versions, plus every verdict kept, and **a review finding no criterion covers becomes a criterion** (`by: review`), failed at that head, blocking until a later review passes it | Findings are a list; the next review does not know them | **Findings become criteria.** Medium. |
| 5 | Review sheet | Same rows and grades. Findings carry `from` (criterion, check, deviation, rule, decision), `fault`, `proof`, `wants`, `seen`; a `skipped` list; a finding against an owner decision fails nothing | `{rule, path, line, what, why}` | Add `proof` / `wants`, deviation source. Medium-small. |
| 6 | Rubric | Same five checks, word for word. Also `doc.md` and `skill.md` rubrics by file kind | Code rubric only | Doc rubric for doc-only changes. Small. |
| 10 | Merge proof | Rows per criterion at head, checks green, **head must contain main's tip** (second brand), rows **carry** to a new head when only main was merged and the change's diff is the same | Rows and head; CI. **Can merge a head never tested with main's newest commits.** Re-reviews after every catch-up | **Require main in head before merge.** Carry saves ~$0.30 a catch-up. |
| 9 | Stall rule | Ask after 2 rounds in a row no shorter, or 3 with no new lowest; no round cap; "keep going N" | Same in effect; cap 10 (owner's call) | None needed. |
| 7 | Rate findings | **A rule advises until it has enough ratings and zero noise** (Google's no-false-positives); one noise → advise; unrated finding on a shipped change counts as noise | Blocks until noise > fix and noise ≥ 2 (owner approved) | Opposite default. Owner's call. |
| 8 | Focused reviewers | A `focus` option on the reviewer (experiment 113); **no pipeline runs several**, no size trigger | 3 reviewers from 400 added lines | Ours goes beyond tea. Keep or drop. |
| 9→15 | Mutation | Pipeline stage after build, before review: Stryker's instrumenter lists mutants, **exactly 150 sampled** by seed, error/console-text ignorer plugin, **each survivor typechecked alone and dropped if it does not compile**; **every survivor blocks** and goes to the test writer, who answers test (checked to kill it), cannot (owner asked) or noise (owner rates). Tea's own CI job only advises | Now advice only; lines capped, not mutants; no typecheck filter | I said tea only advises: that was its CI job, not its pipeline. Choose. |
| 3 | Tests first | Per Property: **each new test must fail on base, each named existing one pass**, read from vitest's JSON report; writer returns whole new files only where `includes` allows; code commits | Whole test check must fail; writer commits; test paths by name | Per-test check. Medium. |
| 19 | Rule changes | **Exam step first**: rule changes the plan lists land in their own PR, by an agent that builds nothing, and the owner says yes before any test or code. CODEOWNERS rows are the exam list. Mutation scope asks on exam files and Stryker disables | Asks at Ship, after build and review are paid for | Earlier is cheaper. Medium. |
| 11 | CODEOWNERS | Same matching; reads **GitHub's approval state** (given, missing → ask, unknown → stuck) | Asks the owner in chat; excludes their own login | Read real approval. Small. |
| 12 | CI wait | green on, pending waits, red → builder, unreadable → stuck | Same | None. |
| 13 | Review before PR | Same: push step pushes the reviewed head, opens or finds the PR, posts verdicts. Also **a review per task**, then one over all criteria | One review at the end | Per-task review. Medium. |
| 16 | Lane lock | **Lease with expiry**, renewed; a dead host's lane is taken over on its own | Holder with no expiry; manual `--take-over` | Lease would need > build time. Low. |
| 17 | Safe retries | Every outside write has an idempotency key: intent row, send, done row; a retry reads the world first | Find the open PR first | Enough for now. Low. |
| 4 | Builder guard | PreToolUse hook (tea starts `claude` itself): shell held to its copy, no push, **no `gh pr review --approve` / merge**; flock so one builder per copy; kills the whole process tree | Push URL that fails | **A child can still run `gh pr merge`.** T3 children take no hook we set. |
| 14 | Report | Status line per job, list price per run; no cross-lane summary found | `cirak report` | Ours goes beyond tea. |

## Fixed on `huey/tea-audit`

Each follows tea's code, read first.

- **Named "no", triage asks** (1, 2): tea's 7 rules with examples and 4 still-yes rules; an ask needs ≥ 2 options; a
  question the plan can carry with a lean is a yes.
- **Criteria, review sheet, rubrics** (18, 5, 6): findings no line covers become lines (`by: review`); tea's sheet
  (`from`, fault, proof, wants, seen, skipped); a finding against an owner decision waits on the owner; rubrics by file
  kind (code, doc, skill), from `.cirak/rubrics/<kind>.md`.
- **Merge proof** (10): merges only a head tested on main's tip; a review carries to a head where only main moved.
- **Ratings** (7): tea's count (fix, noise, open). Tea's review never uses it, so ours only counts too.
- **Focused reviewers** (8): dropped; one reviewer, as tea runs.
- **Mutation** (9→15): tea's stage after the checks: instrumenter list, arid ignorer, 150 sampled by seed, Stryker on
  those only, each survivor typechecked alone. Every survivor blocks and goes to the test writer: a test (checked to
  kill it: green on the code, gone when Stryker runs again), cannot (the owner says), or noise (rated under
  `test_writer/noise`).
- **Tests first** (3): the plan writes properties (`p1`…, new or existing, with the code each checks) and an `api`
  block; a lean writer returns whole new files where `[tests] includes` allows; code commits them on main and reads
  vitest's JSON report: new must be red, existing green; a surprise asks the owner.
- **CODEOWNERS** (11): GitHub's approval state at the head: given, missing (ask), unknown (stuck).
- **Per-task review** (13): each task reviewed on its own lines, then one review over all.
- **Rule changes first** (19): the plan lists rule changes (`exam`) and keeps rule files out of its own files; a
  lean writer writes them whole; code opens their own PR; the owner says yes; code takes main in (a main that changed
  one of them sends them back), runs the checks and CI, and merges, before any test or code. A red check or the owner's
  note sends them back to their writer, three times at most.
- **Lane lock** (16): a lease with expiry and a fence, renewed while code runs.
- **Safe retries** (17): opening the PR and merging go through an intent row, a look, and a done row.

- **Builder guard** (4), for Claude and Codex children: `cirak workspace` marks the child's session
  (`CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID`); one PreToolUse hook (`src/guard-hook.ts`, set in
  `~/.claude/settings.json` and `~/.codex/config.toml`) checks each tool call of a marked session with tea's rules:
  reads and writes (Codex's `apply_patch` too) in the copy and the temp folders, links followed; no command that talks
  to GitHub or the network (`gh`, `git push`, `curl`…); no write outside by a command's shape; no second copy.
  Unmarked sessions pass at once. Codex runs a hook only once the owner trusts it (`/hooks` in Codex).
  - One child per step (tea: a flock per copy): T3 starts our children, and the operator starts a new one only once the
    last ended, so the newest copy for a step owns it. The guard refuses every call of a child whose step went to a
    newer copy, and `cirak built` / `cirak fixed` refuse to save from it.
  - Stray processes (tea: its guard stops the builder's whole tree): code stops every process whose folder is in a copy,
    and what runs under it, once that copy's work is over: after `cirak built` / `cirak fixed`, for older copies when a
    newer one is made, and when a lane's copies are swept (`src/strays.ts`).

- **Exam review** (19, tea's `exam_review`): after the rule changes' PR lands, code runs the checks at its head (red
  goes back to the writer), then one lean review against a line per change (`examCriteria`), judged by main's rules. A
  finding goes back to the writer; only a pass reaches the owner.

Nothing from the audit is left unbuilt.

Choices that differ from tea, for the owner:

- No CODEOWNERS file: no approval needed. Tea's default is unknown (stuck) unless its settings say none.
- The code rubric keeps a `bug` check tea does not have.
- A mutant the owner lets live is not marked in the code: the lane remembers it. Tea's way is a `Stryker disable`
  comment the owner approves.
- Mutation spans are the added lines only. Tea adds the lines of each existing property's code.
