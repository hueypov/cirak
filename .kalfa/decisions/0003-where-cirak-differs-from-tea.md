# Where çırak differs from tea on purpose

Tea parity is the rule (0001). The owner chose these differences; a parity check must not "fix" them.

- The review rubric has a `bug` check that tea's has not: a reviewer that only fills rows misses bugs (docs/runs.md).
- A repo with no CODEOWNERS needs no approval before merge: the owner works alone.
- An added `Stryker disable` comment asks the owner once, at merge, not at the mutation step as tea does
  (`mutation/machine.ts:186`): one question fewer for the owner, and the comment is still caught.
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
- Tea's plan form asks for stories and for how each criterion is checked (`programs/pipeline/briefs/plan.md:45,50,56`).
  çırak's does not: its plan already says which test or reading covers each done-when line, and more fields would make
  every plan longer (owner, 2026-12-22, #53).
- Tea's pipeline stops fixing only when its rounds are spent (`pipeline/machine.ts:88-95,577`). Its older lane code has
  a stall rule: two rounds in a row no shorter, or three with no new lowest (`asks/rules.ts:83-118`). çırak keeps both a
  cap and a rule of its own, which stops one round sooner: two rounds from the same place with no new lowest (#19).
- Tea's ledger refuses each write under an old fence (`asks/claims.ts:11-17`). çırak checks that the operator still
  holds the lane before each step, and before it opens or merges a PR. All lanes run on one machine, so a clash inside
  a step is very unlikely (#21).
- Tea's agents never load the worked-on repo's own Claude settings, hooks, tools or skills
  (`frozen/packages/fabrika/src/agents/claude/rules.ts:6-14`). çırak's build and fix chats are normal T3 chats, and T3
  has no switch for this, so they may load them. The owner runs çırak only on repos they trust, instead of building a
  launcher of our own (owner, 2026-12-22, #24).
- Tea runs mutation testing after every build, and every mutant that survives blocks. In this repo it is off
  (`.cirak.toml`): it took 35-48% of the spend on #58, #62 and #64, and mostly found small text changes. When on, çırak
  mutates only the lines a change adds; tea also mutates each kept property's code (`mutation/scope.ts:103-104`). Look
  at both again before turning it on (owner, 2026-12-22, #24).
- Tea stops every process its builder started (`build/guard.ts:8-29`). T3 starts our builders, so çırak stops what still
  runs in the builder's folder, and what runs under it. A process that moved to another folder can stay (#24).
- Tea's `adr` skill has the record written with the pull request that builds the choice, and a second reader looks for
  clashes with other records (`.agents/skills/adr/SKILL.md`). In çırak the planner names the record, the owner approves
  it with the plan, and the builder writes it in the same PR. The second reader is left out, because çırak's review
  already reads every PR. The number is the PR's number, as in tea (its decision 3699) (#132).
