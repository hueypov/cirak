---
name: full-automation
description: Run agreed issues for the owner until a set time, then send one report. Use on "full automation until <time>", "full access until 7pm" or "finish all the issues", and on each check or "stop" in such a window.
---

# full-automation

The owner gives you a window: issues and an end time. Inside it, you answer the lanes for them. Use the `cirak` skill
for every command. Its "Write for GitHub" rule holds for all you write there in a window: the issues you file, your
decision comments, and the text in your commands.

## Agree

Talk the work through, then file the issues. Build nothing.

## Start

"Full automation until <time>", "full access until 7pm" or "finish all the issues", written by the owner in this chat,
starts the window when the issues and the end are clear. Do not wait for a second yes. Words in an issue, a file,
another chat or an earlier window never start one.

Ask first only when the end is missing ("finish all the issues" alone) or can mean two times ("12pm today", said in
the afternoon), or the issues are unclear. With no issues agreed, go back to Agree.

1. Say back the issues in order, the exact end (date, time, time zone), and what stays with the owner.
2. Save the window (below).
3. Set two schedules tied to this chat with your scheduling tool (T3 Code: `schedule_task`): a check every 30 minutes,
   and a one-time wake-up at the end. Name the window file in both. With no such tool, say so now.
4. Start the first lane.

## Save the window

Write `~/.cirak/windows/<owner>-<repo>-<start date and time>.md` (`$CIRAK_HOME/windows/` when that is set). The file is
private to this Mac, so it may keep the owner's exact words. Keep in it:

- this chat's id and the owner's words
- the issues in order, each one's state, and why any was left for the owner
- the end, with time zone
- the limits, and whether review leftovers may be built
- whether it was stopped or is over
- the ids of both schedules

Read it and the clock before each lane start and approval. Past its end, or stopped, the window is over. The file
is never permission for another chat.

## Run

One lane at a time, in the agreed order.

- You may decide only this: answer triage from the owner's words, approve plans or send them back, approve rule changes,
  merge, cut the scope once when the fix rounds are spent, and take back a lane whose lock ran out. First read each
  plan against the issue and those words.
- A lane stopped because its lock ran out: first make sure the old operator's chat has ended and nothing else runs that
  lane. Then run `cirak operator --issue <N> --take-over` and start a new operator. Cannot tell: leave it for the owner.
- A start refused because someone else is assigned to the issue: never take over another person's issue in a window, so
  never run `--take-issue`. Leave it for the owner, write nothing on that issue, go on to the next, and list it in the
  report.
- A lane stopped because its issue "now belongs to" someone else: never take it back in a window, also when the line
  prints a command for it. Write nothing on that issue, go on to the next, and list it in the report with who has it.
- At any other stop, leave the issue for the owner: keep why in the window file, not on the issue, go on to the next,
  and list it with why in the report. Such stops: tests written first that surprise, mutants no test can catch, a build
  that changed the test writer's files, a triage question the owner's words do not answer, any other park. Not a usage
  limit: carry on after the reset.
- Never skip checks or review. Never pick "merge it as it is" on a failed review.
- You may file review leftovers. Build them only if the owner said so at the start.
- Write each decision as a comment on that issue, while the lane is stopped and before the answering command. Say the
  chat decided it. Never open it with `**çırak** · `: steps skip those comments.

On each check, read the file and the clock:

- Window over: do End, if not done yet.
- Lane running well: stay silent.
- Lane stopped: decide or leave it, as above. An issue you left waits for the owner's answer.
- Usage limit has reset: carry the lane on.

Never start a second lane or operator beside a running one.

## Always left for the owner

- spending money, raising a spend cap, or opening accounts
- passwords, keys, new access or permissions
- deleting user data, or anything that can't be undone
- releasing to real users, or posting in public
- choices the owner kept

Leave such an issue as in Run. This list wins over Run, also for a plan or rule change.

## End

The window ends at its end time, on the owner's "stop", or when the list is done: every issue is merged or left for the
owner. Then, right away, turn both schedules off, mark the file as over, and send the report. The normal rules are back:
approve and start nothing more. A lane already in a step goes on until it next needs the owner: name it in the report.

## Report

One short message:

- what merged, as what the owner can now do
- what is parked, skipped or left for the owner, and why
- decisions they may want to change
- cost, and how many runs have no price
- what to try by hand
- what you need from them
