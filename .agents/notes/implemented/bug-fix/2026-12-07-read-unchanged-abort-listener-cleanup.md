# Agent Note: clean up the abort listener on the unchanged-read short-circuit

Status: implemented

## Problem

The `read` tool registers an `abort` listener on the caller's signal at the
start of every call and removes it on every exit path. The unchanged-file
short-circuit added in `2026-12-07-read-unchanged-short-circuit.md` resolved
early without removing its listener. Every duplicate full read therefore left
one listener attached to the run's abort signal until the run ended.

In an interactive session the signal lives for the whole run, so a model that
re-reads the same unchanged file many times accumulated listeners that held
references to already-resolved promise closures. The listeners are harmless
once the run aborts, but they are never needed after the short-circuit returns.

## Decision

`packages/coding-agent/src/core/tools/read.ts` calls
`signal?.removeEventListener("abort", onAbort)` immediately before resolving
the `[Unchanged: ...]` notice, matching the cleanup every other exit path in
the execute promise already does.

The regression test in `packages/coding-agent/test/read-unchanged.test.ts`
passes a signal double that counts `addEventListener`/`removeEventListener`,
reads a file twice, and asserts the second read detached its listener.

## Alternatives considered

- **Let `{ once: true }` handle it.** The option removes the listener only when
  the signal aborts. The common case is a run that finishes without aborting,
  so the listener survives long after the read has resolved.
- **Wrap the short-circuit in the same cleanup used by the other paths.** The
  other paths remove the listener inline just before `resolve`; duplicating
  that one line keeps the short-circuit consistent without restructuring the
  promise or moving cleanup into a `finally` that would also run on rejected
  calls.

## Consequences

- Repeated unchanged reads no longer grow the abort signal's listener list.
- No change to what the model sees: the notice text and the `full=true` escape
  are unchanged.
