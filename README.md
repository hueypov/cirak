# çırak

Fabrika's workflow on tea's cheap, code-driven loop, run from T3 with any model per step. See [PLAN.md](./PLAN.md).

## Install (local, for now)

```sh
pnpm install
cd packages/cirak && pnpm link --global      # puts `cirak` on your PATH
for d in ~/.claude/skills ~/.agents/skills; do
  for k in setup-cirak adr domain-modeling; do ln -s "$PWD/../../skills/$k" "$d/$k"; done
done
```

## Use

In any repo, say **"setup cirak"** in a chat. The agent runs `cirak init --facts`, reads the code, asks you a few
questions, and opens one PR with `.cirak.toml`, `.kalfa/kalfa.toml`, `AGENTS.md`, and the glossary and decisions you
confirmed.

## Where checks run

Without `checks.github`, GitHub handles merge CI. The usual pre-review checks still run.
Run one command in the checkout and commit the settings and workflow moves together.
The lane and `cirak check --pr N` use the settings committed on the default branch.

| Command | What must pass |
| --- | --- |
| `cirak ci hosted` | GitHub CI, if present |
| `cirak ci local --github every` | Local checks and every external GitHub check and status |
| `cirak ci local --github required` | Local checks and the checks and statuses GitHub marks required for this PR |
| `cirak ci local --github none` | Local checks alone |

Both GitHub selections wait if nothing matches. With `none`, çırak skips GitHub check reads and moves
workflows whose first line is `# cirak: managed` to `.cirak/workflows/`. Other modes restore them unchanged.
Mutation and unmarked workflows stay active. If Git ignores the parked directory, force-add each moved
file by name when staging the switch.

On the Mac, install Git, sign in with GitHub CLI, and put the package manager and all check tools on PATH
(in this repo, Node, pnpm and gitleaks). Run only trusted PRs. Install and checks execute on your Mac in
a fresh detached checkout with a separate home and no inherited GitHub tokens. A failed install stops the run.
Otherwise every named check runs in order. A moved head or unavailable runner leaves CI pending.
Resume to retry. Each watch runs once and never dispatches a workflow.

For a hand-opened PR, run `cirak check --pr N`. The short `cirak/checks` status shows the result on
GitHub. A posting error leaves the verified local result intact. In this repo keep hosted CI through
installation, then use the newly installed `cirak ci local --github none` and commit the switch.

## Skills

`skills/adr` and `skills/domain-modeling` come from [kamp-us/tea-fabrika](https://github.com/kamp-us/tea-fabrika)
(`.agents/skills/`), adapted to read either records layout. `domain-modeling` is from Matt Pocock's skills, MIT
([license](./skills/UPSTREAM-mattpocock-skills-LICENSE)).
