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
