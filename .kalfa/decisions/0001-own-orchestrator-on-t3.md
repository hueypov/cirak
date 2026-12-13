# çırak is its own orchestrator on T3, and follows tea's live code without importing it

çırak carries an issue to a merged PR from T3 Code chats. Tea-fabrika already does this job, but its steps live only in
`frozen/packages/pipeline`: private, frozen, on an older Effect, running agents through its own Agent SDK and ACP harness,
and tea's own rules forbid importing it. `libfabrika`, the reusable rebuild, has no pipeline steps yet. So çırak keeps its
own orchestrator, and each step does what tea's running code does, checked against tea's file and line, never its notes
or plans. Where the two differ on purpose, a decision says so (0003).

## Considered Options

- Import tea's pipeline and add a T3 runner: blocked by the reasons above.
- Become a thin T3 client of `libfabrika`: the likely end state, once its pipeline steps exist.
