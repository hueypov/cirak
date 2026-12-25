---
name: adr
description: Record one owner decision as an ADR in `.kalfa/decisions/`. Use on "record this decision", "write it down", "ADR for X", and when a hard-to-reverse, surprising choice with a real trade-off gets settled.
---

# adr

> **Where records live.** Read `.kalfa/kalfa.toml`: each `[[records.kinds]]` names its folder. Repos set up by çırak in tea's layout use `.kalfa/decisions/` and `.kalfa/glossary/`; repos with fabrika's layout use `.decisions/` and `.glossary/`. Below, `.kalfa/decisions/` means "the decisions folder this repo names". With no `kalfa.toml`, run `cirak init --facts` and read `records`.

Decisions live in `.kalfa/decisions/`, one file each, named `<number>-slug.md`. The number is the one of the pull
request that adds the record, padded to four digits: `0140-slug.md` for PR 140. Older records keep the numbers they
have. The format is the ADR format in the `domain-modeling` skill: a title, then one to three sentences of context, what
we decided and why. Read the ADR format (`../domain-modeling/ADR-FORMAT.md`, beside this skill) before you write one.

The one exception to "one file each" is `<number>-setup-decisions.md`: the `setup-cirak` skill writes it, with one `##`
section per decision. A decision made after setup gets a file of its own, even on a related topic. When one decision in
the setup file changes, delete only its section, never the whole file.

Write an ADR only when all three hold: the decision is hard to reverse, a reader of the code would
find it surprising, and it was a real trade-off between options. Anything else is a setting, a
guideline in the docs, or nothing to record.

A record lands in the pull request that builds the choice. In a çırak lane the plan names the record, the owner approves
both together, the builder writes it as `0000-slug.md`, and code puts in the PR's number before the merge. A plan
names at most one new record.

A choice with no code gets a docs pull request of its own. By hand:

1. Draft the record as `0000-slug.md` and open the pull request.
2. Rename the file to the pull request's number, and update any mention of the draft name.
3. Push. A `0000-` file never reaches the default branch.

A change to an existing record still lands first, as a rule change, in a pull request of its own.
