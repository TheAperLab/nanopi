# Agent Note: Ledger writes and recall measurement

Status: implemented

## Problem

An oversized newest ledger entry bypasses the prompt budget. A first-command
write can report success before a session file exists, and a write during a
stream can report success before queued follow-ups can see the new instruction.
Recall counters also measure the confirmation text instead of the history for
numbered refs, and interrupting steering can report two starts for one tool call.

## Decision

`/ledger add` requires an idle session because the system section is prepared at
run start. The command and renderer share the same 2,000-token budget, including
the header, labels, and line breaks. The renderer skips a stored entry too large
to fit on its own and still prefers the newest entries that fit.

Ledger writes opt into `appendEntry(..., { persistImmediately: true })` so a
disk-backed session creates its file before confirming the command. The normal
custom-entry path still defers file creation until a conversation starts, and
deliberately in-memory sessions label the confirmation accordingly.

Recall observability reads `details.tokens` and ignores the token count on index
pages. The watcher counts duplicate start events for an active call ID once.

## Alternatives considered

- Rebuild the system section before queued turn requests. It would accept writes
  during streaming, but would require a separate prompt refresh path in an
  active run. The idle check gives the user clear feedback within the existing
  run-start lifecycle.
- Defer the first write and warn that it is pending. This would preserve lazy
  file creation for every session, but a ledger instruction is an explicit
  user write. The opt-in uses the existing session write path before confirming.
- Truncate an oversized instruction. This could preserve the beginning while
  changing the meaning if a constraint ends with an exception. The command
  lets the user shorten the instruction before it is recorded.

## Consequences

A ledger command can create a resumable session with no chat messages. Busy
writes require the user to retry after the run settles. Token counters already
persisted in a session remain the baseline for subsequent measurements.

## Verification

`packages/coding-agent/test/context-ledger.test.ts` checks the exact render cap,
first-command persistence on reopen, rejection during a streaming run, recall
result metadata, duplicate starts, and the provider request after compaction.
