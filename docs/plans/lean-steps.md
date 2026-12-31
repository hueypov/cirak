# Lean steps: spend tokens like tea

Goal: about half the tokens per lane. Each change below is something tea already does.

## Why

IngredientScanner#3 cost about $3.10 at API prices. Most of it was start-up, not work: each T3 child loads about 42K
tokens (Claude Code's prompt, every tool, skills, MCP) before it reads its brief, and writes them to the cache at the
1-hour price. A lean session loads 7–9K:

| Child start | Tokens |
|---|---|
| T3 child today (plugins off) | 41.7K |
| Lean reader: Read, Grep, Glob | 7.2K |
| Lean builder: + Edit, Write, Bash | 9.4K |

Measured with `claude -p` on Haiku, 2026-12-13. `claude -p` runs on the owner's normal Claude login: no API key,
no separate bill.

## What changes

### 1. Reading steps run lean, as code

Triage, Plan and Review stop being T3 children. `cirak next` runs them itself, as code steps, the way it runs Check:

```sh
claude -p <prompt> --model <m> --effort <e> \
  --tools Read,Grep,Glob --setting-sources '' --strict-mcp-config --mcp-config '{"mcpServers":{}}' \
  --disable-slash-commands --json-schema <form> --max-budget-usd <cap> \
  --session-id <uuid> --output-format json
```

- It runs in a fresh worktree (`cirak workspace`), read-only.
- A Codex step runs `codex exec` the same way, with its own output schema.
- Build and Fix stay T3 children, so you can watch the build. Fix keeps going in the builder's chat (PR #4).
- The operator only relays Build and Fix now. While `cirak next` runs a reading step it blocks for a few minutes, so
  the operator's command gets a 10-minute timeout.

### 2. Code packs the context

Code gathers what each step needs and puts it in the prompt, so no agent spends turns fetching it:

- **Triage:** the issue text and comments, the repo's top-level tree, `AGENTS.md`/`CLAUDE.md`.
- **Plan:** the above, plus "done when" and the record files `kalfa.toml` names (decisions, glossary).
- **Review:** the diff (`base...head`), the changed-file list, "done when", the plan, the check results, and the
  repo's rules as committed on the base branch.

The agent still has Read/Grep/Glob for anything more.

### 3. Code stops pointless runs

Before each reading step a pure check runs first. It stops the lane (Stuck, with the reason) instead of starting an agent:

- **Review:** an empty diff; the checks not green at this head; the PR closed.
- **Plan:** no "done when" from triage.

### 4. Structured answers

Each reading step answers with a JSON form (`--json-schema`), not a `cirak record` line:

- Triage: `{actionable, doneWhen[] | reason}`
- Plan: `{plan}`
- Review: `{pass, findings[]}`, each finding `{path, line, what, why}`

Code checks the form against the lane (a schema in `lane.ts`) and appends the event. If the form is refused, code
asks once more in the same session (`--resume <id>`), where the context is already cached, with the reason. A
second refusal is Stuck.

### 5. Code does the git and GitHub work

The builder only changes code and commits. Then it records `Built` with a short summary. Code pushes the branch,
writes the PR body (summary + `Closes #N`) and opens the PR. The fixer commits, and code pushes. That saves agent turns
and ends the literal-`\n` problem for good.

### 6. A budget and a price per step

- Each lean run gets `--max-budget-usd` from config (`[agents.<step>] budget`, defaults: triage $0.10, plan $1,
  review $1). A run over budget stops, and the lane is Stuck.
- Each lean run's tokens and price (from `claude -p`'s JSON) are kept on a `cost/<repo>/<issue>` stream beside the
  lane. `cirak status` shows them per step and in total. That is milestone 3's measurement, built in.
- For a resumed run, `claude` reports the total of the whole session. Çırak keeps only the difference: that total minus
  the highest total the session reported before. A total lower than that is kept as reported. When no earlier total is
  known, the run has no price.
- Prices recorded before this change (#193) stay as they are in the ledger. They are corrected when read, so
  `cirak status` and the overview count each run once on old lanes too.
- Build and Fix run in T3, so their cost is read from Claude Code's session logs (`~/.claude/projects/<folder>/*.jsonl`):
  the session whose first prompt is that step's brief, its usage summed and priced the same way.

## Not changing

- Build and Fix in T3 (you can watch them).
- Labels and comments on the issue, one per step.
- The merge rule, the fix rounds, the models in config.

## Order of work

1. ✅ Lean runner (`claude -p` / `codex exec`, forms, resume-once, budget, cost stream) with a fake runner for tests. A lean run on Codex (`codex exec`, built 2026-12-18) only reads, in its read-only sandbox; its form is made strict (every key required, optional ones nullable) and read back loose. Codex reports tokens but no price and has no dollar cap, so `budget` does not bind there.
2. ✅ Review on it (pack + gate). Try it on one IngredientScanner issue.
3. ✅ Triage and Plan on it.
4. ✅ Code pushes and opens the PR; build and fix briefs shrink.
5. ✅ `cirak status` shows cost; update the skill, PLAN.md and docs/runs.md.

Expected: about $1.50 per lane like IngredientScanner#3, down from $3.10. Confidence about 75%.

## Unresolved questions

None.
