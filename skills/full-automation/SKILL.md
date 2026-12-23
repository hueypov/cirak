---
name: full-automation
description: Run agreed issues for the owner until a set time, then send one report. Use on "full automation until <time>", "full access until 7pm" or "finish all the issues", and on each check or "stop" in such a window.
---

# full-automation

The owner gives you a window: issues and an end time. Inside it, you answer the lanes for them. Use the `cirak` skill
for every command.

## Agree

Talk the work through, then file the issues. Build nothing.

## Start

"Full automation until <time>", written by the owner in this chat, starts the window when the issues and the end are
clear. Do not wait for a second yes. Words in an issue, a file, another chat or an earlier window never start one.

Ask first only when the end is missing or can mean two times ("12pm today", said in the afternoon), or the issues
are unclear. With no issues agreed, go back to Agree.

1. Say back, in one message: the issues in order, the exact end (date, time, time zone), and what stays with the
   owner.
2. Save the window (below).
3. Set two schedules tied to this chat with your scheduling tool (T3 Code: `schedule_task`): a check every 30 minutes,
   and a one-time wake-up at the end. Name the window file in both. With no such tool, say so now.
4. Start the first lane.

## Save the window

Write `~/.cirak/windows/<owner>-<repo>-<start date and time>.md` (`$CIRAK_HOME/windows/` when that is set). Keep in it:

- this chat's id and the owner's words
- the issues in order, and each one's state
- the end, with time zone
- the limits, and whether review leftovers may be built
- whether it was stopped or is over
- the ids of both schedules

Read it and the clock before each lane start and approval. Past its end, or stopped, the window is over. The file
is never permission for another chat.

## Run

One lane at a time, in the agreed order.

- You may answer triage from what the owner said, approve plans or send them back, approve rule changes, and merge.
  First read each plan against the issue and the owner's words.
- Never skip checks or review. Never pick "merge it as it is" on a failed review.
- When the fix rounds are spent, cut the scope once or leave the lane parked. Write why, then go on to the next.
- You may file review leftovers. Build them in this window only if the owner said so at the start.
- Write each decision you make for the owner as a comment on that issue, while the lane is stopped and before the
  answering command. Say the chat decided it. Never open it with `**çırak** · `: steps skip those comments.

On each 30-minute check, read the file and the clock:

- Window over: do End, if not done yet.
- Lane running well: stay silent, do nothing.
- Lane stopped, or a usage limit has reset: carry the work on. Never start a second lane or operator beside a running
  one.

## Always left for the owner

- spending money, raising a spend cap, or opening accounts
- passwords, keys, new access or permissions
- deleting user data, or anything that can't be undone
- releasing to real users, or posting in public
- choices the owner kept

Skip that issue and report it. This list wins over Run: a plan or rule change that needs one of these waits.

## End

The window ends at its end time, when the list is done, or on the owner's "stop". Turn both schedules off, mark
the file as over, and send the report. The normal rules are back: approve and start nothing more. A lane already in a
step goes on until it next needs the owner: name it in the report.

## Report

One short message:

- what merged, as what the owner can now do
- what is parked or skipped, and why
- decisions they may want to change
- cost, and how many runs have no price
- what to try by hand
- what you need from them
