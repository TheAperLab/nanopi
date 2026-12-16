# Agent Note: Read cold session message bodies from JSONL

Status: implemented

## Problem

Compaction removes entries from model input, not from the session manager's heap. An old tool result can still hold tens of kilobytes even though normal turns only need its entry ID, role and usage. Rebuilding context also copied all entries and walked the branch twice, even with a short kept range.

## Decision

A persisted manager records physical byte spans for message lines. After compaction (or reopening a compacted session), large bodies outside the active context become lazy properties. Metadata stays available without a read, and the decoded-body cache has a byte budget. `/tree`, recall and exports still read the original text. There is no new file format, and `--no-session` does not spill to disk.

Rewrites write one JSONL record at a time to the atomic temporary file described in [session rewrite is one rename](../bug-fix/2026-11-09-session-rewrite-is-one-rename.md). Spans change only after a successful rename. A fork rebinds inherited lazy properties after writing its own file, whether that happens at fork creation or with its first user or assistant message. Those properties no longer need the source file after the write, even on a path with no compaction. A cold read checks the entry ID and rebuilds the spans if another writer moved the records; it does not make concurrent writes mergeable.

The manager reuses the active branch and projection until a write or leaf change. The returned arrays remain independent, so the agent loop can append its own messages without modifying the cached projection.

## Alternatives considered

- **Move old bodies to sidecar files.** Reading a body would not depend on the transcript inode, but this duplicates history and adds a lifetime policy for files that forks and exports still require.
- **Keep whole entries lazy.** Less metadata in memory, but ordinary usage accounting and branch replay would then read old records just to inspect a role or timestamp.
- **Evict everything before the checkpoint.** Keeps memory low without offsets, but removes the history that makes branching and recall possible, including in-memory sessions.

## Consequences

Steady-state heap no longer scales with the total bytes of large replaced message bodies in a persisted session. Opening the transcript still parses it once, and rewriting still writes the full log; only the rewrite's transient allocation is bounded by record size. Explicit history operations may pay synchronous reads and need the transcript to remain available.

`packages/coding-agent/test/session-manager/cold-messages.test.ts` covers multibyte bodies crossing a read chunk, reopen, an external rewrite, source deletion after both immediate and delayed fork writes, non-persisted sessions and projection invalidation. `packages/coding-agent/test/session-manager/atomic-rewrite.test.ts` keeps the atomic publish invariant.
