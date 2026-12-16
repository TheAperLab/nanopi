# Agent Note: Read history rows do not replay before the next answer

Status: implemented
Archived: 2026-12-02

Ref: shinytale/agent/nanopi#931

## Problem

pi-ui folds exploration calls into one "Exploring" group. A `read` call draws
its own inline tool row (`• Read <path>`) while it runs, and
`installExploringBlock` also emits a `pi-ui-exploring` history row on
`tool_result` ([subagent-widget.ts](../../../packages/coding-agent/src/modules/pi-ui/src/subagent-widget.ts)).
That history message is delivered with `deliverAs: "nextTurn"`, which queues it
for the next prompt. The result is a block of `Read …` rows at the start of the
next turn: after the user's new message, before the agent begins answering. The
user sees them as part of the new prompt rather than as the agent's earlier
work.

The first fix for #931 only filtered `SKILL.md` reads. Other `Read …` rows kept
appearing in the same place, so the issue was not resolved.

## Decision

`installExploringBlock` skips successful `read` results entirely; the inline
tool row from [tools.ts](../../../packages/coding-agent/src/modules/pi-ui/src/tools.ts)
remains the single visible record of the call. Other exploration tools keep
their history rows, and errors still surface through the tool renderer.

This supersedes the narrow `SKILL.md` filter recorded in
[historical snapshot](../../archived/bug-fix/2026-12-01-skill-reads-leave-no-exploring-row.md).

## Alternatives considered

- **Hide every read row, including the inline tool row.** Rejected: the user
  asked to keep reads the agent produces normally. The inline row is exactly
  that record; only the delayed replay is noise.
- **Suppress rows only before the first assistant message of a run.** Rejected:
  the history row is queued for the *next* run, so by render time it is
  indistinguishable from rows generated during that run without changing the
  delivery contract. A filter at the producer is the smallest change.
- **Keep the `SKILL.md` path check.** Rejected: it handled one kind of read and
  left the reported burst of ordinary `Read …` rows in place.

## Consequences

- The transcript keeps the inline `• Read <path>` row at the time of the call.
- List and search calls still produce grouped Exploring history rows.
- `packages/coding-agent/test/pi-ui-exploring-group.test.ts` pins that a read
  result emits no history row while a list result still does.
