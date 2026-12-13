# Agent children are guarded by a tool hook, not a sandbox

Build and fix run as T3 children (Claude or Codex), and T3 gives çırak no way to set a child's sandbox. So `cirak
workspace` marks the child's session, and a PreToolUse hook (`guard-hook.ts`, set in `~/.claude/settings.json` and
`~/.codex/config.toml`) refuses its calls outside its copy, its talk to GitHub, merges and pushes, as tea's builder check
does. Sessions not marked pass at once. The cost: the hook must be set up on each machine, and Codex asks once to trust it.
