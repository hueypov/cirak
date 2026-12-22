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
  through asks and notes (`pipeline/machine.ts:1285-1293`). In çırak each step reads the issue's title, body and
  comments when it starts. An edit made while a step runs is not seen until the next step, and nothing is dropped or
  retried. So chats wait until the lane stops before they edit the issue (`skills/cirak/SKILL.md`). #74 built an
  automatic retry; the owner closed it as too much code for the need (2026-12-22).
- Tea reads only its ticket text. In çırak every step that shows the issue also shows all its comments, oldest first,
  without çırak's own. A later comment from someone with write access (OWNER, MEMBER, COLLABORATOR) wins over the
  body. A comment from anyone else is shown as outside input, never as the owner's decision. Owners settle things in
  comments, and on #39 the lane planned the opposite of the owner's choice, because it was only in a comment (#40).
- In tea every review finding blocks, and one that no criterion covers becomes a criterion of its own. In çırak
  only three kinds block: a done-when line that is not met, a normal run that breaks, or accepted work that is
  lost. Everything else is advice, with no fix round and no test, and no finding adds a done-when line. Otherwise
  reviews do not end (owner, 2026-12-22).
- Tea runs 3 builds before it asks (`pipeline/machine.ts:91,577`). çırak gives one fix round by default
  (`[fix] rounds` can change it), then the owner merges the work as it is, cuts the scope or closes. A plan marked
  small skips the test writer and mutation. Small issues should finish in 10 to 20 minutes (#96).
- Tea stops a review when a kind has no rubric (`review/gate.ts:89-95`). çırak uses the rubric it ships, so a new
  repo gets reviewed before it writes rules (#34).
- Tea's reviewer reads `CLAUDE.md` and `AGENTS.md` (`rules.ts:28`). çırak's also reads `.kalfa/kalfa.toml` (#35).
- Tea saves its merge proof with the criteria and rows, and checks it again when loaded (`ship/ready.ts:121-131`,
  `ship/machine.ts:255-261`). çırak's proof holds the PR and commit, is made right before the merge and is never
  saved. The ledger keeps what passed and at which commit (#36).
- Tea can put a PR in GitHub's merge queue (`services.ts:95-111`). çırak only merges straight in, until a repo that
  uses it has a queue (#37).
- Tea gives code, docs and skills a verdict each (`review/verdict.ts:26,42-43`). çırak gives one for the whole
  change: one fail sends the PR back in both, so a split would not ship docs sooner (#38).
- Tea cannot drop a listed rule change after the plan is approved: its exam step wants every listed file
  (`exam/machine.ts:112-121`), and `no` at `exam_merge` asks again (`pipeline/machine.ts:784-785`). In çırak the
  owner can drop a listed change, or send the lane back to planning, while the rule changes' PR waits on them. In #50
  a ruled-out change could not leave the list, and the lane had to restart (#77).
