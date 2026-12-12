# Spike result (milestone 0) — 2026-12-12

Question: do the pinned kalfa 0.x packages fit together for çırak?

Answer: yes.

- `@kalfa/cli` 0.1.0 found `@hueypov/cirak` through its `kalfa.cli` field: `pnpm exec kalfa cirak spike …` runs.
- `@kalfa/codehost` 0.1.2 over `@kalfa/github` 0.1.2 read a real issue (`hueypov/sub-test#1`), token from `gh auth token`. A missing issue came back as none, not a crash.
- `@kalfa/program` 0.2.0 + `@kalfa/ledger` 0.2.0 SQLite (`node:sqlite`, `.cirak/ledger.db`): each run moved the lane one step and the next run went on from it: triage → plan → build → review → ship → done.
- Typechecked clean on effect 4.2.1, Node 26.2, first try.

Not tested yet: writes to GitHub (comments, labels, merge), a crash in the middle of a step, two issues at once.
