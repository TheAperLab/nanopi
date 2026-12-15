# Agent Note: `/review` and `/simplify` split by report-only vs edit-in-place

Status: implemented

## Problem

Both commands take a recent diff and say something about it, and both descriptions
opened with "Review ..." so the autocomplete list gave the user no way to pick
between them. Issue #1108 asked whether the two overlap enough to merge. Their
mechanisms differ in a way that cannot be merged: `/review` runs one tool-less
`modelRegistry.complete()` call over the diff and physically cannot write the
tree, `/simplify` sends a follow-up user message into the main session so the
agent can read context, edit the changed lines, and run tests. Without a stated
boundary each one also did half of the other's job: `/simplify` would report
correctness bugs it found, and `/review`'s rubric lists maintainability.

## Decision

The descriptions carry the difference in their first line:

- `/review` — "Read-only reviewer for defects and risks in a diff (no edits)"
  (`packages/coding-agent/src/modules/builtin-commands/review.ts`,
  `packages/coding-agent/src/core/slash-commands.ts`,
  `packages/coding-agent/docs/slash-commands.md`).
- `/simplify` — "Apply readability cleanups to recently changed lines (edits
  files)" (`packages/coding-agent/src/modules/pi-simplify/src/index.ts`).

`/simplify`'s prompt adds one paragraph: stay inside readability, do not run a
defect audit, and list any correctness or security problem in the summary so it
can be handed to `/review`
(`packages/coding-agent/src/modules/pi-simplify/src/prompt-builder.ts`).
`/review`'s rubric is unchanged — it already excludes style nits.

The two prompt edits are local deltas on top of the vendored `pi-simplify`
snapshot and are listed with the existing deltas in
[the vendored-extras sync note](../../implemented/process/2026-10-28-vendored-extra-tests-and-head-sync.md).

## Alternatives considered

- **Merge into one command.** `/review` can review a base branch or a single
  commit without touching the tree, which `/simplify` cannot do (it only sees
  the working diff and always edits). `/simplify` edits files and runs tests,
  which the review rubric refuses. Neither behavior fits in the other.
- **Delete `/simplify` and let `/review` handle cleanups.** Loses in-place
  edits and the changed-line range guard that keeps a cleanup pass from
  rewriting unrelated code.
- **Rename one of the commands.** Breaking change for the command list and user
  muscle memory; the descriptions were the actual failure, since the mechanisms
  were already distinct.

## Consequences

- A user reading autocomplete can tell report from edit without invoking either.
- `/simplify` no longer silently fixes bugs it trips over; those findings now
  have to be carried to `/review` by the user. The prompt keeps a worthwhile
  finding out of the diff rather than losing it.
- pi-simplify carries one more local delta versus upstream, so the next HEAD
  sync has to reapply the prompt paragraph and the description.
