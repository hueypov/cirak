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
these by hand. If `cirak.configured` is true, say so and ask whether to redo the setup before going on.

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
4. Each settled choice you found: "Is <choice> settled on purpose?" A yes becomes an ADR.
5. Each unclear or doubled domain word: "Is **Member** the same as **User** here?"
6. Publish: "Does this repo publish packages?" Default: no. A yes adds the publish workflow (step 4b).

For an empty repo, ask instead: what it is, the stack, the test command, and where it deploys.

## 4. Write the files

Use the layout the facts name. With `records.layout` `fabrika`, keep its folders and point `kalfa.toml` at them.
With none, use tea's layout (`.kalfa/…`). Create a folder only when a file goes in it.

- **`.cirak.toml`** — the repo's settings. Leave models out unless the owner asked: the user file holds the defaults.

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
  rounds = 2          # fixes before the owner is asked (tea: 3 builds)
  ```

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
- **Decisions** — one ADR per choice the owner confirmed as settled, with the `adr` skill. None the owner didn't confirm.

## 4b. Workflows

Nothing merges through çırak on a head with no GitHub checks, so the repo needs workflows. Read `ci` from the facts:
the workflow files the repo already has. Never change, move or delete any of them.

Write `.github/workflows/<name>.yaml` from this skill's `workflows/<name>.yaml` for:

- `check` and `text-rules`, always;
- `mutation`, only when `.cirak.toml` has `[mutation]`;
- `publish`, only on the owner's yes to "Does this repo publish packages?".

Skip a name whose file already exists (`.yaml` or `.yml`): leave it alone and name it in the PR body. If the repo
already has workflows, say in the PR body that they were kept as they are.

Fill the slots:

- `{{install}}` — the `[checks] install` command, as one shell line.
- `{{steps}}` (check) — one step per `[[checks.run]]`, at the steps' indent:
  `      - name: <name>` then `        run: <run as one shell line>`.
- `{{src}}` (mutation) — the source folder Stryker mutates, for example `packages/x/src`.

Then make these two changes for the repo, and no others:

- **Default branch.** check and text-rules run on pushes to `main`. Ask GitHub for the repo's default branch:
  `gh repo view --json defaultBranchRef --jq .defaultBranchRef.name`, or `git ls-remote --symref origin HEAD` if `gh`
  cannot reach it. Do not trust the local `origin/HEAD`: it is missing when the repo was not cloned and stale after a
  rename. If it has another name, put that name in place of `main` in their `branches:`. If you cannot read it (no
  remote, no network), ask the owner for the default branch; never leave `main` on a guess.
- **Package manager.** The templates use pnpm. For a repo on npm, yarn or bun, change every pnpm command in them to
  the repo's own, run steps included, and swap the `pnpm/action-setup` step and the `cache:` value for its own. Keep
  every action pinned by full sha. What to change:

  | pnpm (where) | npm | yarn | bun |
  | --- | --- | --- | --- |
  | `pnpm/action-setup` step | drop it | a `corepack enable` step | `oven-sh/setup-bun`, pinned |
  | `cache: pnpm` | `cache: npm` | `cache: yarn` | drop it |
  | `pnpm add -D …` (mutation) | `npm install -D …` | `yarn add -D …` | `bun add -d …` |
  | `pnpm exec stryker` (mutation) | `npx stryker` | `yarn stryker` | `bunx stryker` |
  | `pnpm -r publish …` (publish) | `npm publish --access public --provenance`, plus `--workspaces` in a workspace | see below | `npm publish --access public --provenance` |

  Yarn's version decides the rest (`yarn --version`, or `packageManager` in `package.json`):

  - **Yarn 1 (classic)**: Stryker's add is `yarn add -D -W …` in a workspace, `yarn add -D …` otherwise. Publish with
    npm, which comes with setup-node and reads `NODE_AUTH_TOKEN`: `npm publish --access public --provenance`, plus
    `--workspaces` in a workspace. Yarn 1 has no `yarn npm publish`.
  - **Yarn 2+ (Berry)**: Stryker's add is `yarn add -D …`, with no `-W` and no `--silent`. Publish with
    `yarn npm publish --access public`, or `yarn workspaces foreach -A --no-private npm publish --access public` in a
    workspace. Yarn 2+ never reads `.npmrc`: set `YARN_NPM_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}` in the publish
    step's `env:`, next to `NODE_AUTH_TOKEN`.

  On pnpm, one thing can change. Each template's `pnpm/action-setup` step passes `version: 10`, which a repo with no
  `packageManager` in `package.json` needs. If `package.json` sets `packageManager` (for example `pnpm@10.8.0`),
  delete the step's `with:` and its `version` line in every workflow you write. pnpm/action-setup then reads the
  version from `packageManager`. If both are set, it stops with "Multiple versions of pnpm specified" and the check
  never runs. A single-package pnpm repo needs nothing else: the mutation template passes `--workspace-root` to
  `pnpm add` only when `pnpm-workspace.yaml` exists.

Run `actionlint` on each file you wrote before the PR, with shellcheck installed so its shell pass runs; fix what
it reports. The templates' node scripts run with `shell: node {0}`, so shellcheck does not read them.

## 5. Open the PR

- If the repo has no commits (`git.hasCommits` false), ask before making the first commit on the default branch.
- Otherwise branch `<prefix>cirak-init` (the owner's branch prefix if they have one, e.g. `huey/`), commit, push, and
  open one PR titled "Set up çırak". The body lists each file and one line on why, and each workflow left alone.
- If there is no GitHub remote (`git.github` null), commit on the branch and tell the owner it is local only.

## 6. Report

Two or three lines: the PR link, what you filled, and anything you could not decide. Nothing else.

## Rules

- Never write to the default branch without the owner's yes.
- Never record a word or a decision the owner did not confirm.
- Never change code; settings, records and CI workflows only.
