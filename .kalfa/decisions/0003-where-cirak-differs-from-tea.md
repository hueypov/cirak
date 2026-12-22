# Where çırak differs from tea on purpose

Tea parity is the rule (0001). The owner chose these differences; a parity check must not "fix" them.

- The review rubric has a `bug` check that tea's has not: a reviewer that only fills rows misses bugs (docs/runs.md).
- A repo with no CODEOWNERS needs no approval before merge: the owner works alone.
- An added `Stryker disable` comment asks the owner once, at merge, not at the mutation step as tea does
  (`mutation/machine.ts:186`): one question fewer for the owner, and the comment is still caught.
- After a failed review with findings, tea starts the test writer right away (`pipeline/routes.ts:332`).
  By default, çırak waits for the owner's approval first. The owner can rate findings as noise or add a note
  before the writer's tests bind the fixer. A repo can turn off the wait so lanes can run without an owner.
- Tea keeps the body from the first `filed` fact (`pipeline/program.ts:1957,1998`). Owner decisions reach steps
  through asks and notes (`pipeline/machine.ts:1285-1293`). çırak keeps the issue title and body live so the owner
  can change a decision while a step runs. If either changes during the step, çırak drops the result, logs why
  on the lane and retries the step with the new text. Retries are limited so repeated edits cannot loop forever.
- In tea every review finding blocks, and one that no criterion covers becomes a criterion of its own. In çırak
  only three kinds block: a done-when line that is not met, a normal run that breaks, or accepted work that is
  lost. Everything else is advice, with no fix round and no test, and no finding adds a done-when line. Otherwise
  reviews do not end (owner, 2026-12-22).
