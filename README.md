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

## Skills

`skills/adr` and `skills/domain-modeling` come from [kamp-us/tea-fabrika](https://github.com/kamp-us/tea-fabrika)
(`.agents/skills/`), adapted to read either records layout. `domain-modeling` is from Matt Pocock's skills, MIT
([license](./skills/UPSTREAM-mattpocock-skills-LICENSE)).
