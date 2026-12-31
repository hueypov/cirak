# çırak (`cirak`) — plan

Code: private repo [hueypov/cirak](https://github.com/hueypov/cirak).

Fabrika's workflow and repo records, tea's cheap code-driven loop, run inside T3 with any model per step.

## Goal

- You chat in a project's own T3 thread. You say "file this and work on it". çırak works in that folder: no clone.
- An operator takes the issue through triage → build → review → fix → ship.
- Each step can use a different model (e.g. Codex builds, Opus reviews).
- No terminal. Works in every repo.
- Far fewer tokens than fabrika on the build side.

## What we keep, what we change

| From | Keep | Change |
|---|---|---|
| fabrika | records in the repo: `.decisions/`, `.glossary/`, `.patterns/`, `AGENTS.md` | — |
| fabrika | chat workflow: grill an idea, file it, record decisions | skills come from tea instead (see Skills) |
| fabrika | the flow: issue → operator → stages → ship | — |
| fabrika | — | no big skill preloads for each build step; no agent running the loop |
| tea | code decides the next step, runs checks, merges | — |
| tea | builder ≠ reviewer, a cap on rounds, a budget | — |

## Pieces

1. **`cirak`: a kalfa plugin (code, Node, Effect v4).** It makes all the decisions. It ships as `@hueypov/cirak` and exports a `subcommand` for `@kalfa/cli`, so it runs as `kalfa cirak …`. It also ships a standalone `cirak` command (same commands), for repos that don't install kalfa, in any language.
   - `kalfa cirak next <issue>` prints the next step, its model, and the exact brief.
   - `kalfa cirak record <issue> <step> <result>` saves what happened.
   - `kalfa cirak check <pr>` runs the repo's checks itself (typecheck, tests). No agent.
   - `kalfa cirak ship <pr>` merges under the repo's own rules. No agent.
   - Built on kalfa, not from scratch:

     | Need | kalfa package |
     |---|---|
     | the command and its subcommands | `@kalfa/cli` |
     | one issue's lane: its events on a ledger stream, folded by a pure state machine (`lane.ts`); appends name the revision read, so two writers can't both move it | `@kalfa/ledger` (SQLite) |
     | GitHub: issue, comments, labels, PR head, merge | `@kalfa/github` typed routes (codehost has no label or merge writes yet) |
     | repo records: decisions, glossary, patterns | `@kalfa/records` |
   - **kalfa versions are pinned exactly** (`0.2.0`, not `^0.2.0`). We bump them by hand, on purpose, when tea ships something we want.
   - On GitHub, two things, written by code:
     - **a label** for the current step (`cirak:build`, `cirak:review`, …), so you can filter issues by step;
     - **one short comment per step** (plan approved, PR #12 opened, review FAIL with 2 findings, merged, cost), so the history stays on the issue for you, other sessions and agents, even if the local SQLite file is lost.
2. **Operator (cheap model, tiny prompt).** A T3 subagent on Haiku. Its only loop:
   `cirak next` → start a T3 subagent with that model + brief, in its own worktree → `cirak record` → repeat.
   It never reads the issue or the code. It stops when `cirak` says done or "needs you".
3. **Step briefs (short templates).** Issue URL, done-when list, which repo files to read (`AGENTS.md`, related decisions), and what to report back. A few hundred tokens, not whole skill files.
4. **Per-repo config `.cirak.toml`.** Model per step, check commands, max fix rounds (default 3), merge rule. A user-level file holds the defaults.
5. **User-level skill `cirak`** in `~/.claude/skills/`. It teaches the main chat to file the issue and start the operator. Same in every project.

## Setting up a repo (`cirak init`)

Starts on its own the first time çırak meets a repo with no `.cirak.toml`. You can also start it any time by saying **"setup cirak"** in a T3 chat, in any repo. It works for new and existing repos, with or without tea.

1. **Code reads the facts** (`kalfa cirak init --facts`, no agent): language, package manager, lockfile, scripts (test, typecheck, lint, build), CI files, CODEOWNERS, branch rules, and which record folders already exist (fabrika's or `.kalfa/`).
2. **An agent reads the codebase** (Sonnet), using those facts: what the project does, its main parts, its domain words, choices that look settled.
3. **It asks you**, one short question at a time, only what the code can't answer: e.g. "is this the right test command?", "is `Member` the same as `User` here?", "should merges ask you first?". Each question comes with its best guess.
4. **It fills the files:**
   - `.cirak.toml`: checks, models (from your user defaults), merge rule;
   - `.kalfa/kalfa.toml`: where records live (points at fabrika folders if they exist);
   - `AGENTS.md`: a short map of the repo (kept under 200 lines);
   - glossary: the first domain words you confirmed;
   - decisions: only the choices you confirmed as settled, one ADR each.
5. **It opens one PR** on a `huey/cirak-init` branch, so you can read everything before it lands. Nothing is written to `main` directly.

A brand-new, empty repo skips step 2 and asks a few more questions instead (what it is, stack, test command).

## Flow

```text
you: "let's file this and work on it"
  main chat → report skill → GitHub issue
  main chat → starts operator (Haiku)
operator loop (cirak decides each step):
  triage  → small model, labels + done-when list
  plan    → short plan posted on the issue; you say "ok" in chat (the one gate)
  build   → e.g. Codex, opens PR
  check   → cirak runs checks (code)
  review  → e.g. Opus, PASS / FAIL with findings
  fix     → builder again, up to 3 rounds, then asks you
  ship    → cirak merges (code) once checks + review pass
operator → one-line result back to your chat
```

## Skills

Copied from tea's `.agents/skills/` into `cirak/skills/`, shipped with çırak. Short, and no `fabrika` command needed.

- **Chat:** `grilling`, `adr`, `domain-modeling` (glossary), `write-pattern`, `handoff`, `to-spec`, `to-tickets` (file the issue).
- **Steps:** tea's `plan` and `review` become the plan and review briefs.
- Each skill is edited to find records through `kalfa records`, so it works with either layout.
- Codex reads `.agents/skills/`; Claude reads `.claude/skills/`, linked to the same folder. One copy.
- Before copying: ask tea's owners, since tea has no license file yet.

## Records

Read through `@kalfa/records`, which reads `.kalfa/kalfa.toml` to find each folder.

- **Repos with fabrika folders** (`.decisions/`, `.glossary/`, `.patterns/`, e.g. lexema) keep them. `cirak init` writes a `kalfa.toml` that points at them. Nothing moves.
- **New repos** get tea's layout: `.kalfa/decisions/`, `.kalfa/glossary/`, `.kalfa/patterns/`, `.kalfa/runbooks/`.

## Models

Each step has a main model and a backup. If the main one fails (limit hit, provider down, errors), the step retries once on the backup, so the issue never stops for a model.

| Step | Main | Backup |
|---|---|---|
| operator | Haiku | Opus |
| triage | Haiku | Opus |
| plan | Opus | Opus |
| build / fix | Codex (GPT‑6) | Opus |
| review | Opus (Codex later, once there is a Codex plan) | Opus |

Change any step at any time:

- **your own choice, in all repos:** the user-level file (`~/.config/cirak/config.toml`), which wins key by key;
- **one repo's default:** `.cirak.toml` in that repo, for people whose user file does not set it;
- **one issue:** say it in chat ("build this one with Sonnet"); `cirak` saves it on that issue only.

A change applies from the next step on; a step already running finishes on its model.

**Fix runs in the builder's chat** when fix and build use the same model: the operator sends the fix there with
`t3_thread_send` instead of starting a new child. It skips a child's startup (~30–45K tokens) and the builder already
knows the code. Reviews always start fresh, so the reviewer never saw the build.

```toml
[agents.build]
model = "codex:gpt-6-luna"
backup = "claude:opus"
```

## Merge rule

Copied from tea's `deliver`:

- **You approve the plan, once, up front.** Nothing is built before your "ok".
- **Then it merges on its own** when checks and review pass, under the repo's own rules (merge queue or auto-merge).
- **CODEOWNERS still binds.** If it names an owner, that approval is still needed.
- **No agent approves a PR**, and no agent answers a question meant for you.
- **Per repo, `[ship] ask = true`** in `.cirak.toml` makes it ask you before merging too.

## Milestones

0. ✅ Spike: one tiny kalfa plugin with one subcommand, a `@kalfa/program` machine on a SQLite ledger, and one `@kalfa/codehost` read. Proves the 0.x packages fit together.
1. ✅ `cirak` plugin: `init --facts`, `next`, `record`, `check`, `ship`, config, briefs. Tests with kalfa's in-memory ledger and host.
2. ✅ Operator + skills wired to T3 subagents. `sub-test#1` ran end to end and merged (see [docs/runs.md](docs/runs.md)).
3. Measure: tokens and dollars per issue. First run: IngredientScanner#3, about $3.10 at API prices (see [docs/runs.md](docs/runs.md)).
4. ✅ Lean steps, like tea: reading steps as lean `claude -p` runs, code-packed context, forms, budgets, cost per step. See [docs/plans/lean-steps.md](docs/plans/lean-steps.md).
4b. ✅ More from tea: code checks the plan, builders report where they left it ([docs/plans/plan-check.md](docs/plans/plan-check.md)); catch up with main, duplicate check in triage, big plans split into tasks ([docs/plans/catchup-dupes-tasks.md](docs/plans/catchup-dupes-tasks.md)).
5. Clean up: docs, install steps, defaults.

## Not in scope (for now)

- Epics and multi-PR plans.
- UI review with screenshots.
- Replacing tea; we can swap `cirak`'s engine for tea's later if it proves out.

## Unresolved questions

None.
