# Runs

## 2026-12-12 — hueypov/sub-test#1, first end-to-end run (milestone 2)

Issue: add a Scripts section to the README. Result: [PR #2](https://github.com/hueypov/sub-test/pull/2) merged as `8ff8659`.

Events: Triaged → Planned → PlanApproved → Built (#2) → ChecksFailed → Stuck → Resumed → Stuck → Resumed (recheck) → ChecksPassed → ReviewPassed → Merged.

Models: operator Haiku; plan, build, review Opus (no Codex plan right now, so build ran on its backup).

What it found, and what changed in çırak:

1. **T3 can't start a child in another project.** We first gave çırak its own clone per repo. The owner chose
   otherwise: lanes start from a chat in the project's own folder, with no clone. Each step gets a fresh worktree
   from that folder (`cirak workspace`), at a ref çırak keeps per PR (`refs/cirak/pr/N`), so lanes running side by
   side never read each other's PR. `.cirak.toml` is read as committed on main (`refs/cirak/base`).
2. **Main was red, not the PR.** sub-test's typecheck needs `packages/db` built first. The first check failed and
   the fixer correctly stopped. çırak now re-runs a failed check on main and parks as "main is already red";
   `cirak resume --recheck` re-runs checks after an outside fix.
3. **Haiku refused once**, because the task came from another agent's thread. The operator prompt now says the
   owner started the lane.
4. **The PR's `Closes #1` didn't close the issue**: the builder wrote the body with literal `\n`. çırak now closes
   the issue itself after merging, and the build brief asks for `--body-file`.

Not measured yet: tokens and dollars per step (milestone 3).

## IngredientScanner#3 — 2026-12-13

Swift app, check is an `xcodebuild` build. Lane: Triaged → Planned → PlanApproved → Built (#13) → ChecksPassed →
ReviewFailed → Fixed → ChecksPassed → ReviewPassed → Merged. The first review caught a real bug ("E160B" read as
"E1608"); one fix round.

Cost at API list prices, from Claude Code's session logs:

| Step | Model | Tokens | Cost |
|---|---|---|---|
| triage | Haiku | 337K | $0.01 |
| plan | Opus | 405K | $0.55 |
| build | Opus | 960K | $0.89 |
| review ×2 | Opus | 1018K | $1.06 |
| fix | Opus | 675K | $0.53 |
| operator ×2 | Haiku | 1949K | $0.05 |
| **lane** | | **5.3M** | **$3.09** |
| owner's chat while it ran | Opus | 2264K | $1.36 |

Almost all tokens are cache reads. The big cost is start-up: each child writes ~45K tokens to the cache at the 1-hour
price before it reads its brief. What followed: plugins off (−7.5K per child), fix in the builder's chat (#4), and
[lean steps](plans/lean-steps.md).
## Lean review trial — 2026-12-13

The lean reviewer (`claude -p`, Read/Grep/Glob only, code-packed diff and rules, JSON form) on PR #13's first head
(`f963fcb`), the one the T3 reviewer failed for "E160B" → "E1608":

| Run | Cost | Caught the bug |
|---|---|---|
| T3 child, Opus (the real lane) | $0.48 | yes |
| lean, Opus, medium effort | $0.27 | **no**, passed it |
| lean, Opus, high effort | $0.34 | yes, same finding plus E150B/E472B |

So review defaults to high effort. One sample: watch the next lanes.

## Lean triage and plan trial — 2026-12-13

IngredientScanner#2 (unit tests for matching), at the default branch's tip, code-packed issue + rules + file list:

| Step | Model | T3 child (#3's lane) | Lean |
|---|---|---|---|
| triage | Haiku | $0.01 | $0.004 |
| plan | Opus | $0.55 | $0.15 |

Both answers were sound: six checkable done-when lines (one of them flags a bullet with no code behind it), and a
40-line plan that names the files, five tests, the check command and the risks.

## IngredientScanner#2 — 2026-12-13, first lane on lean steps

Triaged → Planned → PlanChangesAsked → Planned → PlanApproved → Built (#14, opened by `cirak built`) → ChecksPassed →
ReviewPassed → Merged. **$0.90** for the lane (#3: $3.09 with a fix round): triage $0.003, plan $0.14 + $0.12,
build $0.51, review $0.13. Operator and the owner's chat are not counted.

Hard to start:

1. Each owner answer started a new Haiku operator, and the third one refused: the task came from the chat, not the
   owner. Now the chat keeps its one operator per issue and sends it `continue`.
2. `cirak approve` demanded `--recheck`. Fixed: the flag defaults to false.
3. The plan said "Refs #2", but çırak always closes the issue it ran. Left as is: a lane is one issue, done.

## Plan check trial: IngredientScanner #1 (2026-12-13)

Lean triage (Haiku) and the new plan form (Opus), run by a script, nothing kept.

- The plan passed `checkPlan` on the first ask: 5 files (all real), 6 done-when lines covered, 5 tests named.
- Plan cost $0.25 (19K cache write, 40K cache read, 4.7K output). #2's plan was $0.14; #1 is a bigger issue and the
  form adds output.
- Found: triage wrote a done-when line about the branch and PR, and the plan said to rebase and push the owner's old
  local branch. Both prompts now say code does branches, pushes, the PR and the checks.

## Catch-up, duplicates, tasks trial (2026-12-13)

Lean triage and plan with the new forms, run by a script, nothing kept.

- IngredientScanner #10: triage held it ($0.003): the issue waits on "who are the target users?". It looked at #11
  as a possible duplicate and said no.
- IngredientScanner #9: triage $0.003, plan $0.22. The plan passed every check on the first ask and stayed one task.
- Catch-up is tested with real git (clean merge pushed forward, conflicts push nothing). A real catch-up waits for
  two lanes at once.

## Review sheet trial: PR #13's buggy head again (2026-12-13)

The new sheet (a row per done-when id, findings under rubric ids, code gives the verdict), Opus, high effort, on
`f963fcb` (the "E160B" → "E1608" bug):

| Prompt | Cost | Caught the bug |
|---|---|---|
| sheet, without "the rows are not the whole job" | $0.50 | **no**: every row passed, no findings |
| sheet, with it ("hunt for what no row names, try inputs the tests do not use") | $0.41 | yes: c3 failed, plus a `bug` finding at LabelText.swift:48 |

Rows alone make a checklist reviewer. The bug-hunt sentence must stay.

## Triage with the bar and questions (2026-12-13)

Lean triage (Haiku) with yes / no (one of the bar's six rules) / ask:

- IngredientScanner #10 ($0.003): ask. "Who are the Turkish and Italian UI for: shoppers in Turkey and Italy, or
  speakers who live elsewhere?" Before, it closed the issue as not actionable.
- IngredientScanner #7 ($0.002): ask, for the real contact email, bundle ID and team ID. Only the owner has them.


## Mutation step on çırak's own diff (2026-12-13)

`mutate` at `huey/tea-e` (Parts A–E against main), 60 lines sampled with seed 14 (58 ranges), pnpm, vitest:
40 seconds in all (install, add Stryker, run). 54 survivors. Most are prompt text in `briefs.ts` (a
`StringLiteral` blanked, no test notices). Real ones too: `lane.pr === null` flipped in the fix brief, `[check]`
emptied in `runCheck`, and `tests._tag !== "Proven"` forced true. A fix round gets the first 25.

Stryker cannot run from `npx -p` (it cannot see the repo's TypeScript or vitest). It must be added to the copy with
the repo's own package manager, and named with `--plugins` under pnpm.
