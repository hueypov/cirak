# Tea parity for #11: criteria ids, review sheet, rubric, merge proof

This note checks the four features #11 brought from tea against tea's own code.
It is a record, not a plan.

- tea-fabrika commit read: `17ece7ecfc0e264d4c9c8231c08ff9b71aae0a9a`.
- Tea paths below are under `frozen/packages/pipeline/src/`. `frozen/packages/fabrika/src/` has no criteria, sheet, rubric or merge-proof code (a grep for `criterion` and `rubric` finds only shell grammar and titles).
- çırak paths are under `packages/cirak/src/`.
- Every line was read at these commits. Nothing is cited from memory or from `docs/plans/tea-audit.md`.

| Feature | Verdict | What is left |
| --- | --- | --- |
| Criteria ids | differs | Decisions D1, D2 |
| Review sheet | differs | Decisions D3, D8 |
| Rubric | differs | Decisions D4, D5 |
| Merge proof | differs | Two gaps fixed (D9 decided); decisions D6, D7 |

## 1. Criteria ids — differs

**Same.**

- An id `c<n>` that a criterion keeps for life, and a version that goes up when its words change. Tea: `criteria/book.ts:33-34` (Version), `:96-97` (`nextId`), `:108-119` (`reworded`). Ours: `criteria.ts:11`, `:17-23`, `:64-91` (`revise`).
- Who made it: plan, owner or review. Tea: `criteria/book.ts:41-43`. Ours: `criteria.ts:14`.
- A problem a review finds that no criterion covers becomes a criterion of its own, `by: "review"`, under the next id, failed at that head. Tea: `criteria/book.ts:183-229` (`withRound`). Ours: `criteria.ts:43-51` (`withFound`).
- On a lane, the review grades a review-added criterion by its own row. Tea: `criteria/book.ts:194-197`. Ours: `criteria.ts:47`.
- Words are compared with runs of space as one and no full stop at the end. Tea: `criteria/mark.ts:41`. Ours: `criteria.ts:34`.

**Differs.**

- **Id reuse.** Tea's counter only goes up, and a removed id is "never given again". Tea: `criteria/book.ts:75-76`, `:17`, `:121-124`. Ours: `nextOf` takes the largest live id plus one (`criteria.ts:37`). If the owner drops `c3`, the highest, the next new line is `c3` again. → **D1**.
- **History.** Tea keeps every wording and files each review row as a verdict with its own id `v<n>`. Tea: `criteria/book.ts:49-54`, `:70-72`, `:99-100`, `:264-276` (`historyOf`). Ours keeps only the current wording (`criteria.ts:17-23`) and the last pass list (`Judged`, `criteria.ts:57`). → **D2**.

## 2. Review sheet — differs

**Same.**

- Rows graded `pass`, `fail` or `unseen`; a pass needs `where`; a limit is never a pass. Tea: `stages/review/sheet.ts:60-79`, `:258-260`. Ours: `review.ts:148-154`, `:303-310`.
- Five sources for a finding: criterion, check, deviation, rule, decision. Tea: `stages/review/sheet.ts:86-104`. Ours: `review.ts:156`, `:158-168`.
- Fault, proof and wants kept apart; `seen` is `ran` or `read`. Tea: `stages/review/sheet.ts:107-125`. Ours: `review.ts:158-168`.
- `formProblems` checks the form, never the review's truth: one row per criterion, a fail needs a finding, a pass may not have one, a decision must exist. Tea: `stages/review/sheet.ts:220-292`. Ours: `review.ts:295-334`.
- Verdict from the sheet by code: any failed row or open finding (not against a decision) fails; else an unseen row stops; else pass. Tea: `stages/review/verdict.ts:26-36`, `:51-63`. Ours: `review.ts:396-424`.

**Ours, stricter (not a gap).** A `check` finding must name a check in the kind's rubric (`review.ts:319-322`), and a `rule` finding must name a rule file (`review.ts:323-325`). Tea types the rule file (`stages/review/sheet.ts:94-97`) but does not check the check name.

**Differs.**

- **Finding ids and state.** Tea gives each finding a stable id from a hash of its kind, origin, file and fault, plus an `open`/`closed` state. Tea: `stages/review/sheet.ts:127-138`, `:189-209`. Ours keeps a finding as text only (`review.ts:337`). → **D3**.
- **One verdict per kind.** Tea works out a verdict per kind of text (`stages/review/verdict.ts:42-43`) and posts one comment per kind (`stages/review/render.ts:71`, `:114`). Ours gives one verdict for the change (`review.ts:396`). The lane's next step is the same: any fail sends the work back, an unseen row stops (tea: `stages/review/verdict.ts:51-63`). What differs is what the PR shows. → **D8**.

## 3. Rubric — differs

**Standing checks, side by side.** Tea's rubric text sits in `frozen/packages/pipeline/rubrics/*.md`. It is loaded by `stages/review/pack.ts:308-326` (`RUBRIC_FILE`, `readRubric`).

| Kind | Tea | Ours (`rubric.ts`) | Verdict |
| --- | --- | --- | --- |
| code | tests-prove-it, no-silent-catch, no-guess-on-unknown, smallest-change, no-secret | the same five, plus **bug** (`rubric.ts:45`) | same, plus `bug` |
| doc | says-what-the-code-does, one-job-per-page, plain-words, no-secret | the same (`rubric.ts:62-65`) | same |
| skill | one-reading, says-when, no-hidden-power, no-secret | the same (`rubric.ts:79-82`) | same |

- **`bug`** is ours, kept by the owner's choice. It is not a gap. `rubric.test.ts` checks it stays in the default code rubric.
- **Kinds.** Tea's three text kinds map to ours one to one (`stages/review/pack.ts:309-313`; ours `rubric.ts:11-23`). Same.

**Differs.**

- **No rubric found.** Tea keeps no rubric in the pipeline code; a kind whose rubric file is missing stops the review as `rubric_unknown`. Tea: `stages/review/pack.ts:16-17`, `:315-326`, `stages/review/gate.ts:89-95`. Ours falls back to the rubric çırak ships (`rubric.ts:95-102`). → **D4**.
- **repo-rules.** Tea reads `CLAUDE.md` and `AGENTS.md` as the repo's rule files (`stages/rules.ts:28`). Ours also reads `.kalfa/kalfa.toml` (`review.ts:53`). Verdict: **differs**. → **D5**.

## 4. Merge proof — differs

**Same.**

- A brand only one file can put on: no object literal is a `ReadyToMerge`. Tea: `stages/ship/ready.ts:109-131`. Ours: `ready.ts:11-13`.
- Every criterion needs a pass at its current version, at the head that will land. Tea: `stages/ship/ready.ts:86-104` (`rowFor`). Ours: `ready.ts:38`, `:56-60`.
- Red or running checks at that head never merge; green ones go on. Tea: `stages/ship/ready.ts:36-41`, `stages/ship/gate.ts:55-61`. Ours: `ready.ts:41-42`.
- A straight merge lands only a head tested on main as main is now. Tea: `stages/ship/ready.ts:133-142` (`OnMain`), `:232`. Ours: `ready.ts:39-40`.
- The merge write takes only the proof. Tea: `services.ts:101`, `:111`. Ours: `forge.ts:70`, unchanged: `merge(repo, ready: ReadyToMerge, method)`.

**Fixed.**

- **A lane with no criteria.** Tea's proof needs at least one criterion: "a ticket with none has nothing to prove" (`stages/ship/ready.ts:62-63`). Ours made a `ReadyToMerge` from an empty list. Now `readyToMerge` refuses it (`ready.ts:55`). The rules PR, which has no criteria by design, keeps its own path (`readyRules`, `ready.ts:68`).
  Tests, in `ready.test.ts`:
  - "is never ready when the lane has no done-when line, as tea's proof needs one"
  - "still readies the rules PR, which has no done-when lines"
  - "makes no ReadyToMerge from a plain object: forge.merge takes only the proof" (a `@ts-expect-error` check, so `tsc` fails if a plain `{pr, sha}` ever fits)
- **A head with no CI** (fixed in #45, D9). Tea lets only `green` checks go on (`stages/ship/gate.ts:55-61`), and a head with no required checks reads as `pending` (`code-host-github.ts:757-765`), so it never merges. Ours accepted `None`. Now only `Green` is ready, for the feature PR and the rules PR (`ready.ts:41-42`). A repo with no workflows still merges: its local checks at the head are the proof.
  Tests:
  - "is never ready with no CI, and never on red CI", in `ready.test.ts`
  - "p10: a proof with no check at the head is refused for the feature PR and the rule-changes PR", in `ready-no-check-refused.test.ts`

**Differs.**

- **What the proof carries.** Tea's `ReadyToMerge` carries the criteria and passing rows, and `revive` checks a kept one again. Tea: `stages/ship/ready.ts:121-131`, `:227-229`. Ours carries only `pr` and `sha` (`ready.ts:13`), and is never stored. → **D6**.
- **Merge queue and pinned base.** Tea has two doors: `enqueue(ReadyToMerge)` for a repo with a merge queue, and `merge(OnMain)` for one without. Its straight merge pins the base to the tested main where GitHub allows. Tea: `services.ts:95-111`, `code-host-github-writes.ts:325-337`. Ours has one door, with `tested === tip` folded into the one brand. It pins only the head sha (`forge.ts:154-156`). → **D7**.

## Decisions for the owner

Each one is a real choice or would touch more than one module, so it is not fixed here.

- **D1. Never reuse a dropped criterion id?**
  - Options: (a) keep a counter or the retired ids on the lane, as tea does; (b) leave it.
  - Lean: (a). A reused id can match an old pass row. Today the risk is small: `readyToMerge` checks only the live list, and a review re-grades it. It touches `criteria.ts` and the lane's saved state.
- **D2. Keep every wording and every verdict, as tea's book does?**
  - Options: (a) add history to the lane; (b) keep only the current list and last pass.
  - Lean: (b) for now. Nothing in çırak reads history yet. The lane's event log already keeps the old lists.
- **D3. Give findings stable ids and an open/closed state?**
  - Options: (a) hash ids as tea's `idOf`, so a fix round can close a named finding; (b) keep text findings.
  - Lean: (a), in its own issue. It touches the review, the lane events and the fix prompt.
- **D4. When a repo's rubric file is missing: fall back, or stop?**
  - Options: (a) fall back to çırak's rubric (today); (b) stop as tea does.
  - Lean: (a). çırak ships its rubrics in code on purpose. A repo with no `.cirak/` must still get reviewed.
- **D5. Keep `.kalfa/kalfa.toml` as a rule file?**
  - Options: (a) keep it; (b) match tea's two files.
  - Lean: (a). It is where this repo keeps its decisions and glossary.
- **D6. Carry the criteria and rows inside `ReadyToMerge`?**
  - Options: (a) as tea, with a `revive` check; (b) keep `{pr, sha}`.
  - Lean: (b). Ours is made and used in one step and never stored, so there is nothing to revive.
- **D7. Support a merge queue, and pin the merge to the tested base?**
  - Options: (a) add `enqueue` and a second brand, as tea; (b) keep one straight merge door.
  - Lean: (b) until a repo using çırak has a merge queue. The tested-equals-tip check runs just before the merge. The gap is only the short window between that read and the write.
- **D8. One review verdict per kind of text, as tea posts them?**
  - Options: (a) work out and show a verdict for each kind (code, doc, skill), as tea does; (b) keep one verdict for the change.
  - Lean: (b). The lane takes the same next step either way. Per-kind verdicts only change what the PR shows, and they touch the review, the lane events and the PR comment.
- **D9. Merge a head with no CI at all?**
  - Options: (a) match tea: no CI reads as not green, so such a repo never merges through çırak; (b) keep merging when CI is absent (`None`), as before #45.
  - Decided in #45: (a). `None` is never ready. With no `[checks] github`, a repo with no workflows merges on its own local checks at the head, so it is not blocked; a repo with workflows needs a green required check.
