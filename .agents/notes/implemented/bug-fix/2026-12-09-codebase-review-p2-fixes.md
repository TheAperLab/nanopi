# Agent Note: four P2 gaps a static review found, and how each one was pinned

Status: implemented

## Problem

A static review of `todo.md` against `3742a44ff` reported four P2 defects. All four repro read from
code, each has a distinct mechanism, and each one failed silently: no error, no log line, just a
worse answer or a hung promise.

1. **Bash failure digests lost the tail of a long log.** `finishOutput()` in
   `packages/coding-agent/src/core/tools/bash.ts` took `snapshot({ fullText: true })` before
   `closeTempFile()`. `getFullText()` reads the accumulator's temp file synchronously, and that file
   is written through a `WriteStream`, so anything still buffered was not on disk yet. Measured
   directly: a 312,032-character log read back as 102,400 before the stream closed. The digest is
   built from that short text, so a diagnostic past the buffer boundary vanished from the summary the
   model reads. `formatFailure()` deliberately drops the raw tail once a digest exists, so the digest
   was the only copy.

2. **A small context window could not compact.** `DEFAULT_COMPACTION_SETTINGS` reserves 16,384 tokens
   and keeps 20,000 recent. On an 8,192-token window those cannot both hold: `shouldCompact()` fires
   at 8,192 − 16,384, which is already negative, so every turn asks to compact, and the cut point that
   must keep 20,000 recent tokens walks back to the first message, leaving `prepareCompaction()` with
   nothing to summarize and returning `undefined`. The session sat above its threshold and retried
   forever.

3. **`result()` never settled when a run rejected.** `agentLoop()` and `agentLoopContinue()` both
   closed the stream with `() => stream.end()`. `EventStream.end()` only resolves `finalResultPromise`
   when it receives a result, so a caller that awaited `result()` instead of iterating got a promise
   that never settled: the failure looked like a hang. The two `agent-loop` tests that already
   covered rejection only asserted that iteration ended, and that assertion passed either way.

4. **`read` ignored a custom backend's files.** `packages/coding-agent/src/core/tools/read.ts` called
   `fsStat()` and `readLinePage()` unconditionally. A backend that serves files the local filesystem
   cannot see (SSH, a container) got `ENOENT` on `stat` for a file the backend had just listed, before
   any read happened.

Two related gaps came out with them:

5. **Steering drained between sequential tool calls was overwritten.** `executeToolCallsSequential()`
   polls for steering in each gap between calls. `consumed = polled` replaced the previous gap's
   result, so a batch of three calls (two gaps) lost the first gap's messages: already removed from
   the queue, never delivered to the model. Fixed independently upstream
   (`0f5612bb9`, [P1 queue and steering note](2026-12-09-p1-queue-steering-and-headless-ask.md)) while
   this branch was in flight; the merge takes that version, and
   `packages/agent/test/steering-batch-boundaries.test.ts` pins it here.

6. **`ask_user_question` with no receiver hung forever.** `AskBroker.ask()` enqueued and waited with no
   way to cancel, and the tool never passed its `signal` through. In print mode nobody subscribes to
   the prompt, so the promise never settled, not even on abort. Also fixed upstream in `0f5612bb9`;
   this branch keeps only `cancel(requestId)`, which the upstream fix does not expose.

## Decision

Each fix touches one mechanism; the test for each was checked to fail against the code before it.

**Bash:** `finishOutput()` takes the display snapshot and flushes the write stream. The failure
formatter then scans the flushed file in UTF-8 chunks, passing complete lines to the same matcher
used for short, in-memory logs. The log preview and bounded `structuredContent.output` are separate
from the scan: a diagnostic can be reported even when both previews omit it. Success does not scan
for diagnostics. Timeout and abort keep their original status and use the same failure formatter.

**Compaction:** `boundedCompactionSettings(settings, contextWindow)` caps the reserve at half the
window and the recent tail at what remains, returning the settings unchanged when they already fit or
when the window is unknown (`0`). `shouldCompact()` judges against the bounded reserve, and
`prepareCompaction()` takes an optional `contextWindow` and cuts with the bounded
`keepRecentTokens` — both callers in `agent-session.ts` pass `model.contextWindow`. The preparation
carries the bounded settings, so the threshold and the cut are computed from one budget.

**Agent loop:** both `agentLoop()` and `agentLoopContinue()` allocate a `ProducedMessages` box
outside the run and hand it to `runAgentLoop()`/`runAgentLoopContinue()`, which publish their live
message array into it. The rejection handler ends the stream with `produced.messages`, so `result()`
resolves with what the run had, and iteration still ends without an `agent_end` event.

**Read backend:** `ReadOperations` gains optional `assertRegularFile`, and the tool uses `ops.stat`
instead of `fsStat`. Stats feed only the separate stale-read note and the unchanged-read view's
`mtimeMs`/`size`; the hash decides suppression, so a backend without `stat` still gets the guard, with
zeroed size/mtime. Text paging honours a new optional `ReadOperations.textOnlyThroughReadFile`: set, the
page is sliced from the backend's bytes by `pageText()` in `line-reader.ts`; unset (the default, and
every local backend), the streaming reader stays. The flag is a declaration, not an inference — a
custom `readFile` alone does not mean the local path is unreachable, and `tool-streaming-reads.test.ts`
configures custom operations precisely to prove the local reader still streams.

**Steering:** upstream appends into a `const consumed: AgentMessage[]` instead of overwriting, which is
the same fix with one less allocation; the merge keeps it.

**Ask broker:** upstream gives `ask(questions, signal?)` an abort handler that drops the entry and
`ask-user-question.ts` forwards the tool's signal. On top of that, `cancel(requestId)` drops one queued
or active entry by id — the webui has the id (it is what `/chat/user-input` answers with) but had no way
to withdraw a prompt.

## Alternatives considered

- **Put `await closeTempFile()` inside `snapshot()`.** It would make every caller correct by accident,
  but `snapshot()` is synchronous and also runs on the streaming `onUpdate` path, where flushing per
  update would end the stream on the first throttle tick.
- **Read the whole file synchronously after the flush.** That also fixes the write race, but holds
  the whole log while matching. Splitting decoded chunks at `\n` avoids that allocation and keeps
  the existing line numbers, including for CRLF and a trailing newline.
- **Scale `reserveTokens` only, leaving `keepRecentTokens`.** The threshold would fit the window while
  the cut point still could not, which is exactly the `prepareCompaction` → `undefined` path. Both
  numbers have to be bounded together.
- **Make the rejection handler rethrow after `end()`.** Callers holding only the promise would see the
  real error instead of a resolved list. Rejected: nothing awaits the loop's promise (it is
  `void`-called), so the rethrow becomes a process-level unhandled rejection — the failure mode the
  existing `() => stream.end()` comment was written to avoid.
- **Infer "backend-only paths" from `ops.readFile` being custom.** Tried first; it made
  `tool-streaming-reads.test.ts` fail, because that test supplies custom operations to prove the local
  reader streams. Custom operations are not evidence about reachability, so the capability is declared.
- **Give `ReadOperations.stat` a required contract and let backends throw.** Every backend would then
  have to implement it just to say "not available", and the guard would have to special-case the
  throw.
- **Delete the `mtimeMs`/`size` fields from `ReadView`.** The unchanged-read view does not read them,
  but `recordReadView` and the stale-read note share the type, and removing them is a separate change
  from making them optional.

## Consequences

- A failing command's digest can inspect the whole log without holding all of its text. The scan
  still retains the current unfinished line and candidate diagnostics. The structured output cap
  and the separate full-log path do not change.
- A small-window session compacts instead of retrying forever. Its kept tail is smaller than the
  configured 20,000, which is the point: the window cannot hold more. Large-window sessions keep the
  configured numbers untouched.
- A rejected run leaves `result()` resolved rather than pending. This is a behavior change for any
  caller that relied on the promise staying unsettled — that only ever looked like a hang.
- A custom backend that omits `stat` and sets `textOnlyThroughReadFile` gets full reads and paging.
  Backends that do neither keep the old behavior, including the local ENOENT for a path the backend
  only holds remotely.
- `ask()` grows an options argument; existing callers compile unchanged.
- A batch of three or more sequential calls now delivers steering from every gap.

## Testing

Each case was run against the code before its fix to confirm the test distinguishes the two.

- `packages/coding-agent/test/bash-failure-log-race.test.ts` — a diagnostic between two blocks that
  each exceed the rolling buffer and half the structured output cap. The preview omits it, but the
  digest reports its original line number. The test checks that the failure scanner opens a stream,
  never reads the log synchronously, and does not scan a successful command's log.
- `packages/coding-agent/test/failure-digest.test.ts` — compares file and in-memory scans when a
  UTF-8 marker straddles a chunk boundary and the log contains CRLF.
- `packages/coding-agent/test/compaction-small-window.test.ts` — asserts an 8,192-token session both
  crosses `shouldCompact()` and yields a preparation with a bounded tail. Before the fix the tail was
  still 20,000.
- `packages/agent/test/agent-loop.test.ts` — two added cases assert `result()` settles with the run's
  messages. Both time out without the fix.
- `packages/coding-agent/test/read-custom-backend.test.ts` — full read, paged read, out-of-range
  offset and a repeated read through operations with no `stat`. All four fail before the fix with
  `ENOENT ... stat`.
- `packages/agent/test/steering-batch-boundaries.test.ts` — three calls, one message per gap; asserts
  both arrive in context and in the event stream. Against the pre-`0f5612bb9` code only `second gap`
  arrived.
- `packages/extra/test/ask-broker.test.ts` — abort drops the ask and an already-aborted signal never
  prompts (both from upstream); `cancel` drops one request and leaves the rest queued.

`pnpm run check` passes. `tools`, `compaction`, `read-unchanged`, `read-edit-stale`,
`tool-streaming-reads`, `bash-success-log-preview`, `agent-session-compaction`,
`compaction-extensions` and `webui-user-input` pass alongside the new files.
