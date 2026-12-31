# Agent Note: Preserve state when a run, file check, or browser action completes

Status: implemented

Related: [interrupting steering](../feature/2026-11-02-interrupting-steering.md)

## Problem

A sequential tool batch drains steering before the turn hook can end the run. The message then belongs to
neither the transcript nor the queue. An interrupt can also emit two start events for the same skipped call.
The proxy can return a completed message and later overwrite it on abort. Frame replay loses a different
piece of state: a malformed tool call can turn into an accepted empty object.

An LSP scan can count an old empty report as a clean current file. A directory with 201 matches reports
only on 200 without showing that one was omitted. Browser edits lose CRLF line endings, saves on Linux
without Python 3 stop without offering an available fallback, and a fresh terminal prompt and the model
picker both route keyboard input incorrectly. The Todos and debug shortcuts bypass their keybinding registry.

## Decision

- The agent loop tracks drained steering through batch settlement. When a turn ends before scheduling its
  next request, `requeueSteeringMessages` puts those messages ahead of later arrivals. An explicit queue clear
  invalidates earlier drains so messages moved back into a TUI draft stay there. The interruption check
  precedes the normal tool start event so the skipped-call path owns that event.
- Failed next-turn preparation restores undelivered input to its original queue. Follow-ups have
  their own optional `requeueFollowUpMessages` callback to preserve priority. Interruption markers
  are weak references so they survive redelivery without retaining discarded transcripts.
- A cancelled prepared tool skips execution and the after hook. Progress promises get rejection
  handlers immediately because the tool can keep working across event loop turns. The result
  waits for all updates. An execution failure takes priority over an update failure.
- Terminal listener errors reach the prompt caller after the remaining listeners settle.
  Synthesizing an assistant error at that point would emit a second terminal event.
- The proxy releases its reader after the first terminal event. End frames carry the finalized
  `argumentsError` so validation makes the same decision after replay as it does on the provider output.
- Each LSP diagnostics check records a publish revision at document synchronization and checks the same
  open document snapshot. The client rejects mismatched versions when a server supplies one. Empty
  reports count as checked. The directory scan looks for one additional match to tell a complete
  200-file scan from a truncated one.
- Missing Python 3 returns the same typed fallback signal as other metadata constraints, with its own
  reason. The browser offers in-place save and still sends the file version when the user chooses it.
  The editor uses LF for its text state and restores CRLF on saving a uniformly CRLF file.
- A native modal dialog owns keyboard focus in the model picker and restores the preceding focus on close.
  Terminal history moves down only when a history entry is selected. Todos uses the configured selection
  cancel action for input and its hint. The debug action registers its existing default as `tui.debug`.

## Alternatives considered

- Deliver drained steering just before emitting `agent_end`. This keeps the text in the transcript, but
  commits an input after the turn has requested a hard stop. Restoring the queue keeps the input pending
  for the next run and preserves its order relative to newer messages.
- Install Python 3 as a required package dependency. This would make atomic replacement available in
  the packaged Linux environments. The explicit fallback also covers standalone and npm installs
  while preserving the original inode and its attributes when the user accepts the in-place write.
- Require a document version on every diagnostic notification. This would give stronger evidence of
  freshness, but servers may omit it. The publish revision remains the freshness boundary for those servers.

## Consequences

The queue contract includes an optional restoration callback for hosts that drain their own steering
queues. An LSP server that stays silent leaves the file unchecked, and an unversioned late publish
cannot be tied to an exact document version. The in-place path retains its existing interrupted-write
warning. CRLF restoration covers files with consistent CRLF endings.

## Testing

- `packages/agent/test/run-failures.test.ts` covers preparation failures, cancellation, rejected
  progress, interruption retention and terminal event ordering.

- `packages/agent/test/steering-settlement.test.ts` checks pending order, request count and tool-start count
  with both ordinary and interrupting steering. `packages/agent/test/proxy.test.ts` keeps the response open
  and puts trailing data after each kind of terminal event.
- `packages/ai/test/assistant-message-frame.test.ts` validates a replayed malformed call against a schema that
  accepts an empty object.
- `packages/coding-agent/test/lsp-directory-diagnostics.test.ts` checks a silent server, a previously clean
  edited document, and a 201-file directory. `packages/coding-agent/test/webui-file-save.test.ts` checks the
  fallback and the saved inode with Python 3 missing.
- `packages/tui/test/tui-cell-size-input.test.ts` and
  `packages/coding-agent/test/todo-component.test.ts` check remapping and key delivery.
- A Chromium run with the real WebUI components and fixture endpoints verifies Tab, Shift+Tab and Escape
  in the model picker, Arrow Down at a fresh terminal prompt, and two successive CRLF edits through the
  file viewer, including the explicit in-place fallback.
