# Catch up with main, duplicate check, and tasks

Three more ideas from tea. Each is its own step below, and can be merged on its own.

## 1. Catch up with main

Today a PR is checked and reviewed against the main it was built on. If main moves (another lane merges), the PR may
conflict, or pass checks that would fail on the new main. A conflict stops the lane at merge.

### What changes

The Check step catches up first. Code fetches main and the PR, then:

- Main is already in the PR → run the checks, as today.
- Main is not in the PR → code tries `git merge` of main in a fresh worktree at the PR's head.
  - **Clean:** code pushes the merge commit to the PR's branch (forward only, never forced). New event
    `CaughtUp {sha}`; the lane stays at Check and runs the checks on the new head.
  - **Conflicts:** new event `MainConflicts {files}`. The lane goes to Fix with a new problem kind,
    `{from: "main", files}`. The fix brief says: merge main (`git merge refs/cirak/base`), resolve only the conflicts,
    keep both sides' intent, commit. `cirak fixed` also checks the copy now has main in it.
- Always a merge, never a rebase: the commits review judged stay the same commits (tea's rule).

Ship does not catch up. If main moved after review, GitHub merges anyway when it can. If GitHub refuses because of a
conflict, Ship sends the lane back to Check, which catches up. This keeps extra reviews rare: one more review only
when main really changed the PR.

A conflict counts as a fix round. Simpler, and 3 rounds is plenty for a merge.

### Cost

A clean catch-up is pure git: $0, then one more check and review (about $0.30). A conflict adds one fix round
(about $0.50).

## 2. Duplicate check in triage

Today triage can say "duplicate", but it never sees the other issues.

### What changes

- `Forge.issues(repo)`: the newest 200 issues, open and closed, as `{number, title, state}`. Pull requests left out.
- The triage pack gets them, without this issue. The prompt: "If one of these is the same change or the same
  problem, it is a duplicate."
- The triage form gets `duplicateOf: number | null`. Code checks the number is in the list. The comment then says
  "Duplicate of #N".

### Cost

About 2K more input tokens on Haiku: under $0.001.

## 3. Big plans split into tasks

Today one builder does the whole plan, and its context grows with every file it reads. On a big issue that costs more
and the builder loses focus.

### What changes

- The plan form gets `tasks: [{title, lines: [done-when numbers], files: [paths]}]`. The prompt: "Split only when the
  plan has parts that can be built and tested one at a time, at most 4. Most plans are one task."
- `checkPlan` adds: every done-when line is in some task, every file is in some task, and no task is empty.
- The owner sees the tasks under "Covers", and approves the plan once, as today.
- The Build step gets a task number: `Build {brief, task}`. Each task gets its own fresh builder.
  - Task 1 starts from main. Each later task starts from the lane's branch, where code pushed the last task.
  - The brief has the whole plan, but says: "Build task n only. Earlier tasks are done and committed."
  - `cirak built` after a task that is not the last pushes the branch and keeps `TaskBuilt {deviations}`. After the
    last task it opens the PR, as today.
- Checks and review run once, on the whole PR. Deviations from every task go to the reviewer.
- A fix goes to the last task's builder chat, as today.

### Cost

Each extra task pays a builder start-up again (about $0.40 at Opus), but each builder stays small. Worth it only on
big issues, so the planner is told to split rarely.

## Steps

1. ✅ Catch up: `CaughtUp` and `MainConflicts` events, the `main` problem, the fix brief, `cirak fixed` check, Ship's
   conflict path. Tests with a real git world (as in `local.test.ts`).
2. ✅ Duplicates: `Forge.issues`, the triage pack and form. Tests.
3. ✅ Tasks: the plan form and checks, `Build {task}`, `TaskBuilt`, workspace at the lane's branch, `built` per task.
   Tests.
4. Docs and skill. Then one real lane with two issues at once, to see a catch-up.

Built as planned. Also: after code pushes a catch-up, it waits up to 30 seconds for GitHub to show the new head, so the
checks read the right commit.

## Unresolved questions

None. (Owner: a conflict counts as a fix round; at most 4 tasks.)
