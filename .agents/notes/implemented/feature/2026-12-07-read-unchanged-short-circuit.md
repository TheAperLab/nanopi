# Agent Note: hard guard against re-reading unchanged files

Status: implemented

## Problem

Four prompt-level "save token" rules were discussed in shinytale/nanopi#1010: merge independent calls, redirect long output, read only increments, and never re-emit unchanged files. Two already have deterministic guards: the agent loop batches every tool call in an assistant message into one round trip, and `bash-executor.ts` plus `tool-result-store` truncate oversized output to a temp file with a bounded recall tool. The last two share one real hole: `read` re-emits the full text of a file the model already read and that has not changed. Prompt rules alone cannot enforce this.

## Decision

`read` records a view when it delivers a full, non-truncated file in a context generation. A later full read of the same file, in the same session and context generation, compares the file's SHA-256 with the recorded view: equal hashes return a short `[Unchanged: ...]` notice instead of the full text, different hashes return the full text. `full=true` bypasses the notice. Paged reads (`offset`/`limit`) neither hit nor record views, so a partial read never hides a later full read.

Content hashing is the change detector, not `mtimeMs`+`size`. Metadata can be restored after a same-size edit, which makes it an unsound way to decide that the bytes still match. A hash reads the file from disk but spends no model tokens; it only runs for a candidate full re-read, and full reads are already bounded by the read limit. The recorded `mtimeMs` and `size` stay in the view as metadata about the read; they do not decide suppression.

The hash reads the file by path through a stream, not through `ReadOperations.readFile()`. Custom operations may be remote and cannot be streamed by a local path, so when hashing fails the guard simply does not suppress and the model still sees the text. See [streaming the unchanged-read fingerprint](../bug-fix/2026-12-08-streaming-read-unchanged-hash.md).

Views are keyed by session id and absolute path in `packages/coding-agent/src/core/tools/read-snapshot.ts`. The context generation is the id of the latest compaction entry on the active branch: it stays stable across ordinary turns but changes when compaction drops earlier messages from context, so a compacted conversation cannot be denied content it no longer holds. `edit` and `write` invalidate all views for the file they change, so the model never gets `[Unchanged]` for a file it just modified. The advisory stale-read snapshot is unchanged; only the new output-suppressing view has these guards.

## Alternatives considered

- **Suppress based on the existing advisory `read-snapshot` alone.** That map is global, survives compaction, and is keyed only by path. Reusing it would (a) cross session boundaries, (b) hide content after compaction removed it from context, and (c) confuse the advisory "file changed on disk" hint with a hard "do not emit" decision. Kept the two maps separate.
- **Invalidate on `session_compact` by clearing all views.** The event fires, but views are read lazily; using the latest compaction entry id as a generation key means an old view is ignored without a bulk clear and without coupling the tool layer to module events. Generation stays stable while no compaction happens, so dedup still works across turns.
- **Dedup every read, including offset/limit pages.** A paged read shows only part of the file, so it must not suppress a later full read and must not be recorded as a full view. Restricted dedup to full-file reads.
- **No hard guard; rely on `promptGuidelines` / AGENTS.md.** This is exactly what the issue asked to replace: guidance can be ignored, and the cost is paid every turn. The deterministic notice costs one short line only when a duplicate read actually happens.

## Consequences

- A model that calls `read` twice on an unchanged file now sees a notice instead of text. `full=true` is the explicit escape; with structured tool calls this is a one-field change, not a re-prompt.
- Detecting an unchanged file costs one disk read and one hash on each candidate full re-read. This is deliberate: the guard suppresses context tokens, and the file is already small enough to be read in full. The advisory stale-read check still uses `mtimeMs` + `size`; it is a warning, not a suppression, so the cheaper heuristic is fine there.
- Views live in memory for the process lifetime and are keyed by session id so two sessions do not share a view. No persistence across restarts, which is correct: a new process has no context to dedup against.
- Branch navigation that keeps the same latest-compaction id can leave a view valid while the newly selected branch's context no longer carries the file text. This is a low-frequency explicit operation; `full=true` is the escape hatch. Tying generation to the branch leaf was rejected because `toolResult` messages append on every turn and would make dedup never hit.
- #1 and #2 need no new code from this change. Cross-turn auto-merging of independent calls is not safe to automate without understanding dependencies, so `execute_many` remains the opt-in mechanism.

## Testing

`packages/coding-agent/test/read-unchanged.test.ts` covers unchanged re-read, disk change, a same-size edit with the timestamp restored, `full=true`, compaction generation change, session isolation, edit invalidation, and paged-read safety. The restored-timestamp case is the regression test for the metadata heuristic's blind spot. Existing `packages/coding-agent/test/read-edit-stale.test.ts` still covers the advisory snapshot.
