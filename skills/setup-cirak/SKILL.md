---
name: setup-cirak
description: Set up çırak in the repo you are in — read the code, ask the owner what the code can't answer, fill the repo's records and settings, and open one PR. Use on "setup cirak", "set up çırak", "cirak init", and on your own the first time çırak meets a repo with no `.cirak.toml`.
---

# setup-cirak

You set up one repo so çırak can work in it. Code finds the facts; you read the code for meaning; the owner answers
what neither can. Everything lands in one PR, never straight on the default branch.

## 1. Read the facts

```sh
cirak init --facts
```

It prints JSON: git state, toolchains, package manager, install command, check commands, CI, CODEOWNERS, which records
layout exists (`fabrika`, `kalfa` or none), doc sizes, and whether `.cirak.toml` exists. Trust it: do not re-derive
these by hand.

Ask this first, even for an empty or already configured repo. "Where should checks run before merge,
on GitHub or on your Mac?" Hosted is the default (no `checks.github`): with a `.github/workflows` folder on the default
branch, the merge needs the local checks and the GitHub checks required for the PR; with none, the local checks alone.
So a repo with workflows needs a required check on GitHub (branch protection).
For Mac, ask whether to count every external GitHub check and status (`every`), only those required for the PR (`required`), or just local checks (`none`).
`every` waits when GitHub shows no check. `required`, also as the default, stops for the owner when no check is required.
Confirm Git, authenticated GitHub CLI, the package manager and all
check tools (including gitleaks for secret scanning) are available on PATH. Only run trusted PRs.
If `cirak.configured` is true, ask whether to redo setup now. Stop unless the owner agrees.

## 2. Read the code (skip when `empty` is true)

Read only what you need to explain the project, at most about 30 files: the README, the manifest(s), the entry points,
the top folders, a few core modules, and existing `AGENTS.md` / `CLAUDE.md` / records. Note:

- what the project does, for whom, in two sentences;
- its main parts (folders or packages) and what each owns;
- domain words: nouns the code and docs use for the business, not for programming;
- choices that look settled and would surprise a newcomer (stack, data store, deploy target, a deliberate odd path).

## 3. Ask the owner

One question at a time, each with your best guess, shaped yes/no when you can. Ask only what the code can't answer.
Stop at about eight. Cover, in this order, skipping what is already clear:

1. "This is <two-sentence summary>. Right?"
2. Checks: "Before a PR merges, run <checks from facts>?" (and the install command).
3. Merge: "Merge on its own once checks and review pass, or ask you first?" Default: on its own.
4. Each settled choice you found: "Is <choice> settled on purpose?" A yes goes in the setup decisions file (step 4) if it
   passes the three tests in the `adr` skill.
5. "Do several people run çırak in this repo?" Always ask: the code can't say. For your best guess, run
   `git shortlog -sn HEAD`: more than one person, not counting bots, suggests yes. Authors are only a hint, since a
   person can write code here without running çırak, so the owner's answer decides. It settles `[cirak] minimum` (step 4).
6. Each unclear or doubled domain word: "Is **Member** the same as **User** here?"

For an empty repo, ask instead: what it is, the stack, the test command, where it deploys, and whether several people will
run çırak in it (there is no log to guess from).

## 4. Write the files

Use the layout the facts name. With `records.layout` `fabrika`, keep its folders and point `kalfa.toml` at them.
With none, use tea's layout (`.kalfa/…`). Create a folder only when a file goes in it.

- **`.cirak.toml`** — the repo's settings. Leave models out unless the owner asked: models here are only a
  fallback for people who set none in their user file (`~/.config/cirak/config.toml`). Every other setting here wins
  over the user file.

  ```toml
  [checks]
  install = ["npm", "ci"]

  [[checks.run]]
  name = "typecheck"
  run = ["npm", "run", "typecheck"]

  [tests]               # TS/JS repos tested with vitest; leave out otherwise
  # From the repo root; vitest's JSON report goes where {out} stands. Turns on tests first and mutation.
  run = ["npx", "vitest", "run", "--reporter=json", "--outputFile={out}"]
  includes = ["**/*.test.ts", "fixtures/**"]   # where the test writer may add files

  [mutation]
  most = 150           # mutants sampled per run
  typecheck = ["npx", "tsc", "--noEmit"]       # rejects mutants no build could ship
  # tests = ["src/**/!(*.doc).test.ts"]     # only if some tests read source files as text: Stryker rewrites them

  [ship]
  ask = false          # true: ask the owner before merging

  [fix]
  rounds = 1          # fix rounds before the lane stops and the owner chooses; 1 is the default

  [cirak]              # only on a yes to "Do several people run çırak in this repo?" (step 3); on a no, leave the table out
  minimum = 1          # the oldest çırak version that may work here; an older one is refused and told to update
  ```

  Raise `minimum` once a newer çırak has a rule everyone in the repo must follow, and everyone can update. çırak's
  README, "Two people in one repo", lists what each version brought: take the number from there.

- **`.cirak/rubrics/<kind>.md`** — only if the owner wants the review to hold more than çırak's default checks: one
  rubric per kind of file (`code`, `doc`, `skill`), each check as `- **name** — what it asks`. Left out, the default
  holds. An old `.cirak/rubric.md` still counts for code.

- **`.kalfa/kalfa.toml`** — where records live. In a fabrika-layout repo the paths are `.decisions/`, `.glossary/`,
  `.patterns/`.

  ```toml
  [records]

  [[records.kinds]]
  name = "decisions"
  path = ".kalfa/decisions/"
  prompt = "One hard-to-reverse, surprising choice with a real trade-off per file. Write one with the adr skill."

  [[records.kinds]]
  name = "glossary"
  path = ".kalfa/glossary/"
  prompt = "The project's domain words, in the domain-modeling skill's glossary format."

  [[records.kinds]]
  name = "patterns"
  path = ".kalfa/patterns/"
  prompt = "How the code is shaped now, one doc per pattern, each pointing at the code that holds it."
  ```

- **`AGENTS.md`** — a short map for agents, under 200 lines. If one exists, keep its rules and add only what is
  missing. Sections: what this is (two sentences), the parts (one line each), how to run checks, where records live,
  rules the owner confirmed. Link, don't copy. If there is a `CLAUDE.md` with no content of its own, make it one line:
  `@AGENTS.md`.
- **Glossary** — the domain words the owner confirmed, in `domain-modeling/GLOSSARY-FORMAT.md`'s format, in the
  glossary folder (`GLOSSARY.md`). Only confirmed words.
- **Decisions** — one file, `<number>-setup-decisions.md`, for every choice the owner confirmed as settled that passes
  the three tests in the `adr` skill. Draft it as `0000-setup-decisions.md` in the decisions folder: a title, then one
  `##` section per decision, each with one to three sentences of context, choice and why. If no confirmed choice passes,
  write no file. None the owner didn't confirm.

Apply the first answer after writing the checks. Confirm which CI workflows to manage with the owner.
Add `# cirak: managed` as their first line. Leave mutation.yaml and unrelated workflows untouched.
Run `cirak ci hosted --here` (omit `checks.github`) or `cirak ci local --github every|required|none --here` with the
chosen value. With none, stage the moves to `.cirak/workflows/`, force-adding individual parked files
if ignored. Other choices restore managed workflows. Include the settings and moves in the same PR.
Explain that the default branch's committed settings take effect after merge.

## 5. Open the PR

- If the repo has no commits (`git.hasCommits` false), ask before making the first commit on the default branch.
- Otherwise branch `<prefix>cirak-init` (the owner's branch prefix if they have one, e.g. `huey/`), commit, push, and
  open one PR titled "Set up çırak". The body lists each file and one line on why.
- If you drafted `0000-setup-decisions.md`, rename it to the PR's number, padded to four digits
  (`0001-setup-decisions.md` for PR 1), update any mention of the draft name, the PR body included, and push. Do this
  before you tell the owner the PR is ready.
- If there is no GitHub remote (`git.github` null), commit on the branch and tell the owner it is local only.
  There is no PR number, so before you commit, name the decisions file `0001-setup-decisions.md`, or the next free
  number if a record already has that one, and update any mention of the draft name.

## 6. Report

Two or three lines: the PR link, what you filled, and anything you could not decide. Nothing else.

## Rules

- Never write to the default branch without the owner's yes.
- Never record a word or a decision the owner did not confirm.
- Never change code; limit edits to settings, records and the approved workflow markers and moves.
