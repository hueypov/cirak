# Plan check and plan deviations

Goal: better plans and better reviews for a few cents. Both ideas come from tea.

## 1. Code checks the plan

Today the planner writes free Markdown, and code checks only its length. A weak plan is caught by the owner, or by
the review after an expensive build.

### What changes

The plan form gets fields that code can check. The Markdown stays, for the owner:

```json
{
  "plan": "<Markdown, at most 40 lines>",
  "files": [{ "path": "src/x.ts", "new": false }],
  "covers": [{ "line": 1, "by": "what in the plan does it" }],
  "tests": ["what each test proves"],
  "noTestsWhy": null
}
```

A pure `checkPlan(form, doneWhen, exists)` in `intake.ts` returns a list of problems. An empty list passes:

- Every done-when line (1..n) has a `covers` entry. No entry names a line that is not there.
- Each `files` path that is not new exists on base. Each new path does not exist yet. `exists` reads
  `refs/cirak/base` (`committed` in `local.ts`), so it also works on repos with more than 1500 files.
- `tests` has at least one entry, or `noTestsWhy` says why (for example, a docs-only change).
- The plan is not empty and is at most 60 lines (this check exists today).

### Refine in the same session

`runLean` already asks again once with `--resume` when it refuses a form. The refusal now lists every problem, one
per line. For the plan, it asks up to 2 times, because each round is cheap (the session is cached). Still refused →
Stuck, with the problems.

The owner sees the plan Markdown plus a short "Covers" list under it, so they can check it quickly.

## 2. The builder says where it left the plan

Today the builder writes a free summary. The reviewer reads the plan and the diff, but does not know where the
builder chose to do something else. Those spots are where the bugs are.

### What changes

- `cirak built --report-file <file>` replaces `--summary-file`. The file is JSON:
  `{ "summary": "3–8 lines", "deviations": ["what I did that the plan did not say, and why"] }`.
  Code decodes it. A bad file is refused with the reason, and the builder fixes it and runs the command again.
- `cirak fixed --report-file <file>` takes the same shape. Its deviations add to the lane's list.
- The `Built` and `Fixed` events carry the deviations. The lane keeps them through Check, Review and Fix.
- The PR body gets a "Where this left the plan" section. If the list is empty, it says "Followed the plan."
- The review pack gets the same section, placed before the diff. The review prompt says: "Check each of these
  first. A deviation is fine when it is needed and correct."
- The build and fix briefs ask for the report and explain what a deviation is.

## Steps

1. ✅ Plan form, `checkPlan`, and the refusal with every problem. Tests for each check.
2. ✅ Up to 2 asks for the plan in `runLean`, set per step.
3. ✅ The report file for `built` and `fixed`. Deviations in the events, the lane, and the PR body.
4. ✅ Deviations in the review pack and prompt. Update the briefs and the skill.
5. Run one lane (IngredientScanner #1) and add the costs to `docs/runs.md`.

## Cost

- Plan: maybe +$0.02–0.05, from about 100 more output tokens and the odd extra ask.
- Review: about +200 input tokens. That is a fraction of a cent.

Also: triage and plan are told that code makes the branch, pushes, opens the PR and runs the checks. The first trial
planned "rebase the old local branch and push it", which is code's job.

## Unresolved questions

None. (The owner sees the "Covers" list under the plan.)
