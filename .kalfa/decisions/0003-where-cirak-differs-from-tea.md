# Where çırak differs from tea on purpose

Tea parity is the rule (0001). The owner chose these differences; a parity check must not "fix" them.

- The review rubric has a `bug` check that tea's has not: a reviewer that only fills rows misses bugs (docs/runs.md).
- A repo with no CODEOWNERS needs no approval before merge: the owner works alone.
- An added `Stryker disable` comment asks the owner once, at merge, not at the mutation step as tea does
  (`mutation/machine.ts:186`): one question fewer for the owner, and the comment is still caught.
