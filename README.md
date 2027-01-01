# çırak

Fabrika's workflow on tea's cheap, code-driven loop, run from T3 with any model per step. See [PLAN.md](./PLAN.md).

## Install (local, for now)

```sh
pnpm install
cd packages/cirak && pnpm link --global      # puts `cirak` on your PATH
for d in ~/.claude/skills ~/.agents/skills; do
  for k in cirak full-automation setup-cirak adr domain-modeling; do ln -sfn "$PWD/../../skills/$k" "$d/$k"; done
done
```

The loop turns the skills on. It is safe to run again, from `packages/cirak`, when a skill is added.

## Use

In any repo, say **"setup cirak"** in a chat. The agent runs `cirak init --facts`, reads the code, asks you a few
questions, and opens one PR with `.cirak.toml`, `.kalfa/kalfa.toml`, `AGENTS.md`, and the glossary and decisions you
confirmed.

Say **"full automation until 7pm"** in a chat to have the agreed issues run one by one until then, and get one report.

## Two people in one repo

Starting a lane assigns its issue on GitHub to the person who starts it. If someone else is assigned, the start is
refused before any paid run, and the message names them. To take the issue over from them, run the command the message
prints, such as `cirak operator --issue N --take-issue bora` (or `bora,cem`): it replaces the people named and leaves a
comment that says who took it from whom. If the others assigned are no longer exactly those, it changes nothing and says
who is assigned now. `--take-over` is something else: it replaces a dead operator on your own machine.
`cirak close --keep-issue` removes your own assignment, so someone else can start. You can start again too:
`cirak operator --issue N` then begins a new lane at triage, and keeps the closed lane's history and saved commits.

### Continue from earlier work, or start fresh

When a new lane would begin and the issue already has a work branch on GitHub, the start is refused before it assigns
the issue or runs a model. The message names each branch with its open PR, and prints the command for each choice. This
holds for a take-over, for a start after `cirak close --keep-issue`, and for a plain start:

- `cirak operator --issue N --continue <branch>` begins at that branch's last commit. Triage and the plan see its commits,
  no test writer runs before the first build, and the first builder merges the default branch in. Nothing from the other
  machine is trusted: the lane runs its own checks and review, and only then pushes to the same branch. It uses the open
  PR, or opens one when there is none. The open PR's text is replaced when the lane built something new, and the old text
  stays when nothing new was built. If someone pushed to the branch meanwhile, the lane stops and says so.
- `cirak operator --issue N --fresh` leaves the old branch and its PR as they are, and works on a branch of its own.

Run the command as printed: it keeps `--take-issue` and `--take-over` when you gave them, and `--base` with `--fresh`. With no work branch on GitHub,
nothing is asked. If GitHub cannot list the branches, the start is refused. A lane that already has steps on your machine
goes on as before, and takes neither flag.

### Start on another branch

`cirak operator --issue N --base <branch>` starts a new lane on a branch of your choice, in place of the default branch.
Use it to build on work that is not merged yet, such as a lane you hold before its merge (`--base cirak-139`).

- The lane keeps the branch's name and its tip at the start in its record. Its copies start from that branch, and its
  checks, review and changed files are compared with it. So the review sees only this lane's own changes.
- When the base branch gets new commits, the lane takes them in by a merge before its checks, and runs the checks on both.
- The checks, the install and the agents' rule files come from the base branch. `ship.ask` and the other lane settings
  still come from the default branch.
- "Already red" compares with the base branch too: a check that also fails there stops the lane, and the reason names it.
- The PR goes into the base branch, and so does the PR with the plan's rule changes. The rules reach the default branch
  only with the base's own PR.
- The lane is done when its PR merges into the base. The issue stays open, because the default branch does not have the
  work yet, and a comment names the branch that has it. Close the issue yourself once the work arrives there.
- With `ship.ask = false` the lane merges into its base without asking, also while the base's own lane is held. Nothing
  reaches the default branch by that merge.

Before each step the lane also looks at what became of its base:

- **Merged into the default branch:** the lane builds on the default branch from then on. Its open PR is pointed there, the
  default branch is taken in, and the checks run again, also when the merge was a squash. The PR then shows only the
  lane's own changes, and its merge closes the issue as usual. For a çırak lane's branch the merge is enough, since çırak
  deletes no branch. Any other branch, such as `develop`, must also be deleted: while it is there, it stays the base.
- **Anything else that ends it:** its PR was closed without a merge, it was merged into another branch, it is gone with no
  merged PR, or the lane holds commits of it that its merged PR did not have. The lane stops, merges nothing, and says
  what happened. Bring the base back as the line says and resume, or close the lane.

The merge step can wait for minutes on checks, so the lane looks at its base again after that wait and right before it
merges. So does the merge of the plan's rule changes. If the base ended meanwhile, nothing is merged into it.

A PR merges only if GitHub says it goes into the lane's own base, with or without `--base`. If someone pointed it at
another branch, the lane stops and names both. Point it back on GitHub, then resume.

GitHub cannot point a merged PR at another branch. So when a PR was already merged into the wrong branch, open a new PR
by hand from the lane's branch into the right one, if the work is not there yet, and merge it. Then close the lane with
`cirak close --keep-issue`, and close the issue once the work is on the default branch. For the PR with the rule changes,
land them with a new PR from the `-rules` branch, close the lane the same way, and start it again.

A lane you shared before it had a PR can be the base of another lane, whose PR then merges into the shared branch. The
shared lane never overwrites that work: at its first push it stops and pushes nothing. It names the ref with the new
commits and the ref with its own work, and gives the commands to merge them. Then `cirak resume --recheck --issue N` runs
the checks and the review on both.

The start is refused, and changes nothing, when GitHub has no such branch, when it is one of this issue's own branches,
when its newest PR was closed without a merge, or when it is a çırak lane's branch whose PR is already merged. A base that
has no PR yet may be only on your machine: `cirak share` puts it on GitHub. `--base` is only for a new lane, and does not
go together with `--continue`. Naming the default branch is the same as no flag.

### Branch names

An issue's first lane works on `cirak-N`, after your branch prefix if you set one. A fresh lane takes `cirak-N-2`, or the
next free number. Its rule changes get a branch that ends in `-rules`. `cirak who` shows the PR of the highest number.

### Share work that has no PR yet

A lane's commits stay on your machine until its checks and review pass. To let a teammate continue from them sooner, run
`cirak share --issue N`, then hand the issue over. It pushes the lane's saved commits to its branch and opens no PR. Work
a builder has not handed in yet is not included. çırak never shares by itself, and its guard refuses the command to a
build or fix agent.

- In a public repo, the first run pushes nothing. It warns that anyone could read the commits, and prints the command
  with `--public`. A repo that GitHub does not describe counts as public.
- The repo needs a check with `gitleaks` in its name or command. It runs on every commit to be published, each in its own
  copy with its own install, so many commits take a while. If it fails on one, nothing is pushed.
- It is refused once someone else has the issue, so share first and hand over after. It works on a lane closed with
  `--keep-issue` while nobody else has the issue.
- It is refused before a first build or settled tests are saved, and while the tests written first are not settled.
- The push is never forced. If the branch has commits your lane does not, it is refused.

### When someone else takes the issue

A refused start leaves the issue as it was, or its message says who may still be assigned.

A lane stops once someone else has taken its issue, with çırak or by assigning themselves on GitHub and removing you.
çırak reads the assignee before each step, each answer such as `cirak resume`, and each push and merge. It reads it again
once the checks have run at a merge, before it posts their status, and before the paid review of the rule changes' PR.
The command then fails with one line: who has the issue, whether it is still open, closed or merged, and what you can do.
An issue that was merged once and is open again counts as open. For example:

> did not go on with issue #180: it now belongs to @bora on GitHub, and is still open. Your saved work stays on this
> machine. Pick another open issue. Only if you want to take it back: cirak operator --issue 180 --take-issue bora --take-over

- The lane goes on while you are assigned, alone or beside someone else, or while nobody is. So adding oneself beside
  the first person does not stop their lane: take the issue over with `--take-issue`, or remove them on GitHub too.
- Comments never count, only the assignee.
- A build or fix agent is told to stop and never gets the command to take the issue back. Its guard also refuses
  `cirak operator` and `cirak share`: only you take an issue back or share a lane's work.
- A stopped lane writes nothing to GitHub. A step that was already running keeps its result on your machine. A fix for an
  open PR is not pushed, and stays in the fixer's copy.
- The lane stays at its step until you close it. `cirak close` then ends it on your machine only and leaves the issue
  alone. After you take the issue back, the lane goes on from the same step.
- If GitHub cannot say who is assigned, the command is refused and nothing is pushed or merged, `cirak close` included.
  Run it again later.

When a lane stops or has a question, it asks only in its owner's chat and writes no comment about it on GitHub.
Teammates see that a lane waits by the `cirak:needs-you` label on its issue, or in `cirak who`. When someone else is
assigned to such an issue, a start is refused and prints the exact command to take it over. When nobody is assigned,
nothing is refused: the start claims the issue at once.

This works only when everyone's çırak has it, so the repo's `.cirak.toml` can state the oldest version it accepts:

```toml
[cirak]
minimum = 1
```

An older çırak then refuses every command that reads the repo's settings, before it claims the issue or runs a model.
Its message names the version needed, the version running and how to update: run `git pull` and `pnpm install` in your
çırak folder. A çırak from before version 1 stops too, but its message only says `Expected no excess property at
["cirak"]`. That means the same: update it, and leave the file as it is.

A lane that is already running stops at its next `cirak` command. Nothing is lost: update, then run the same command
again.

Raise `minimum` once a newer version has a rule everyone in the repo must follow, and everyone can update. What each
version brought:

- **1**: checks `minimum`, and claims the issue on GitHub at a start.
- **2**: stops a lane once someone else has taken its issue, before its next step, push or merge.

`cirak who` lists every open issue çırak works on in the repo: who is assigned, its step, its PR and when it last
changed. It reads this from GitHub and changes nothing, so it also shows lanes started on other machines.

When a plan waits for your yes and another open lane plans to change the same files, the message says so above the plan:

> Warning: other open lanes plan to change the same files. This does not block the plan.
> - #12 (@bora): `src/a.ts`, `src/b.ts`

It is only a warning: you can approve the plan as always. Each plan's files are kept in a hidden last line of its plan
comment on the issue, so lanes on other machines are compared too. A rule change dropped with `cirak cut --drop` no
longer counts: the drop's comment keeps the dropped files the same way.

`README.md`, `CHANGELOG.md` and lockfiles are left out in any folder, because nearly every change touches them. The
lockfiles are `pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `bun.lock`, `bun.lockb`, `Cargo.lock`, `uv.lock`,
`poetry.lock`, `Gemfile.lock`, `go.sum`, `composer.lock` and `Package.resolved`.

If GitHub cannot be read, or the check takes more than 10 seconds, the message says what could not be checked, and still
shows the plan. A lane whose file list cannot be read, for example after someone edited the comment, is named there too.

Limits:

- Two machines signed in as the same GitHub user are not told apart.
- With no `minimum` set, a çırak from before version 1 can start without looking at the assignee.
- With `minimum` below 2, a çırak at version 1 reads the assignee only at a start, so its lanes do not stop.
- A step that is running when someone takes the issue runs to its end, and is paid for.
- An open lane with no plan yet, or whose plan came from an older çırak, has no file list. The warning says nothing
  about it.
- A drop posted by an older çırak has no hidden list, so its file still counts.
- The file list is what a plan expects to change, not what the lane has changed.
- The overlap is checked again only when the waiting plan is shown again.

## Settings

Two files, both optional: yours at `~/.config/cirak/config.toml`, and the repo's `.cirak.toml`. Each key is decided on
its own:

| Settings | First | Then | Last |
| --- | --- | --- | --- |
| `[agents.<step>]`: `model`, `backup`, `effort`, `budget` | your file | the repo's `.cirak.toml` | çırak's defaults |
| everything else | the repo's `.cirak.toml` | your file | çırak's defaults |

So a repo's models are defaults for people without their own; a repo cannot force a model. `checks.github` is read only
from the repo's file. `cirak config` prints the result.

### A second account

A backup helps at a usage limit only if it is on another login. Name that login in your own
`~/.config/cirak/config.toml`, then use the name in place of `claude` or `codex` in any step's `model` or `backup`.
Here the same model runs on two accounts:

```toml
[accounts.second]
provider = "claude"             # "claude" or "codex": the program that runs lean steps
t3 = "claudeAgent_second"       # the T3 provider id: operator, build, fix
config_dir = "~/.claude-second" # the login folder: triage, plan, tests, review

[agents.build]
model = "claude:claude-opus-5-6"
backup = "second:claude-opus-5-6"

[agents.review]
model = "claude:claude-opus-5-6"
backup = "second:claude-opus-5-6"
```

- A name holds letters, digits, `-` and `_`, and cannot be `claude` or `codex`.
- Operator, build and fix need `t3`. Triage, plan, tests and review need `provider` and `config_dir`. Leave out what your
  steps do not use, but `config_dir` always needs `provider`. `config_dir` starts with `/` or `~/`.
- Lean steps get `config_dir` as `CLAUDE_CONFIG_DIR` or `CODEX_HOME`, without the API keys and login tokens set around
  çırak, since those would override the folder's login.
- `[accounts]` is refused in a repo's `.cirak.toml`, because logins differ per machine. A repo may use an account's name in
  `[agents.<step>]`, but anyone without that account is stopped until they add it or set their own model. In a shared
  repo, use plain `claude:` and `codex:` names.
- Any other name before the `:` is refused. To use another T3 provider for operator, build or fix, name it:
  `[accounts.cursor]` with `t3 = "cursor"`.
- For lean steps, `claude:` and `codex:` mean the login çırak inherits. If you start çırak from a chat on your second
  account, `claude:` is that second account too, and a `second:` backup is then no way out of its limit.

## Where checks run

Without `checks.github`, the default branch decides. If it has a `.github/workflows` folder, the merge needs the
local checks and the GitHub checks marked required for the PR, as with `required`. If it has none, the local checks
alone decide, as with `none`. An optional GitHub check never holds the merge in either case.
A head that no check passed is never merged.

The local checks run once, before the review, in a clean environment (below). The merge trusts that pass while the
commit is the same, the default branch has not moved, and the pass covers the checks and install set now: the same
install command, and every check with the same name and command. These commits have no such pass, so they are checked at
the merge:

- the one that gives a decision record its number;
- one whose pass is from an older çırak;
- the one that takes a moved default branch into the rule changes' own PR.

The checks also run at the merge when the recorded pass does not cover the current checks, for example because a check
was added after it.

The checks before the review use the settings of the default branch they just took in. The merge reads the settings on
the default branch again when it starts, and once more just before it merges. So a check that lands there while the lane
is on its way to the merge runs first.

If a check fails on the default branch too, the lane stops with "main is already red". Four steps can stop this way:

- the checks before the work's review;
- the checks before the review of the rule changes;
- the merge of the work;
- the merge of the rule changes.

Each of them looks at the default branch once more before it stops. When that check or the install was changed or dropped
there meanwhile, the lane goes on with the new settings.

A check is red on the default branch only when its command ran to its own end there and failed. If it could not start, was
killed or timed out there, or the install or the fetch of that branch failed, the check could not be compared. Then
`cirak next` warns on stderr with the check's name and the reason, and the red stays with the PR.

If the settings do not load at one of these steps, the lane stops without merging, and the reason says where the fix is:

- **On the default branch**, when the repo's `.cirak.toml` has an error.
- **On your machine**, when your çırak is older than `[cirak] minimum`, or your own settings file or an account in it has
  an error. Update çırak or fix that file.
- **In either place**, when `.cirak.toml` uses a model from an account you do not have. Add the account on your machine,
  or change the model on the default branch.

Then resume.

Run one command in the project's folder. It opens a PR with the settings and workflow moves, prints its link, and
leaves your folder alone. With `--here` it edits the files in the current folder instead, with no commit and no PR.
The lane and `cirak check --pr N` use the settings committed on the default branch.

| Command | What must pass |
| --- | --- |
| `cirak ci hosted` (removes `checks.github`) | With workflows, the same as `required`; with none, the same as `none` |
| `cirak ci local --github every` | Local checks and every external GitHub check and status |
| `cirak ci local --github required` | Local checks and the checks and statuses GitHub marks required for this PR |
| `cirak ci local --github none` | Local checks alone |

With `every`, çırak waits if GitHub shows no check. With `required`, it stops for you if GitHub has no required check:
after 2 minutes when nothing is running there, or after 8 minutes when something is. Then require a check on GitHub
(branch protection), or set `checks.github` to `every` or `none`. `cirak/checks` never counts.

With `none`, çırak skips GitHub check reads and moves workflows whose first line is `# cirak: managed` to `.cirak/workflows/`. Other modes restore them unchanged.
Mutation and unmarked workflows stay active. With `--here`, if Git ignores the parked directory, force-add each moved
file by name when staging the switch.

On the Mac, install Git, sign in with GitHub CLI, and put the package manager and all check tools on PATH
(in this repo, Node, pnpm and gitleaks). Run only trusted PRs. In a lane, install and checks execute on
your Mac in a fresh detached checkout with a separate home and no inherited GitHub tokens. A failed install stops the run.
Otherwise every named check runs in order. A check that fails, before the review or at the merge, runs once more in a fresh
checkout; if it passes there, it counts as passed. The issue comment on the checks, or `cirak next` on stderr, names each check
that needed it. A check stopped at the time limit gets no second run. A moved head or unavailable runner leaves CI pending.
Resume to retry. A watch at the merge runs the checks at most once and never dispatches a workflow.

For a hand-opened PR, run `cirak check --pr N`. The short `cirak/checks` status shows the result on
GitHub. A posting error leaves the verified local result intact. In this repo keep hosted CI through
installation, then use the newly installed `cirak ci local --github none` and merge the PR it opens.

## Test the reviewer

After you change the review brief (`packages/cirak/briefs/review.md`) or the reviewer's model, run this in the çırak
folder:

```sh
pnpm --filter @hueypov/cirak review-set
```

It gives the reviewer's model about 20 findings from past reviews (`packages/cirak/review-set.json`), one run each, and
prints which ones it sorts wrong: a real problem marked as advice, or advice marked as a real problem. It uses the
settings of `[agents.review]`, without the backup, and spends money on that model. Nothing runs it automatically.

To confirm a recorded answer, read the case in `review-set.json` and put the date in its `confirmed`, such as
`"2027-01-31"`. The last line printed says how many answers are not confirmed yet.

## Only on repos you trust

çırak's build and fix chats may load the repo's own Claude settings: `.claude/` (hooks, skills, commands) and
`.mcp.json`. Those can run commands on your Mac. Use çırak on your own repos. Before you use it on another one, or
merge a PR that changes those files, read them first.

## Skills

`skills/adr` and `skills/domain-modeling` come from [kamp-us/tea-fabrika](https://github.com/kamp-us/tea-fabrika)
(`.agents/skills/`), adapted to read either records layout. `domain-modeling` is from Matt Pocock's skills, MIT
([license](./skills/UPSTREAM-mattpocock-skills-LICENSE)).
