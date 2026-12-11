# Agent Note: Webui session restore keeps thinking and follows a running turn

Status: implemented

Ref: shinytale/agent/nanopi#938

## Problem

Two defects when a webui tab was closed and reopened:

1. Opening an existing session showed no thinking process. The live stream
   emits `reasoning` SSE events from `thinking_delta`, but the transcript
   reader `toWebuiMessage()` kept only `text` and `toolCall` content blocks.
   A model's `thinking` blocks were dropped on the wire, so a reload rendered
   only the final answer.
2. Opening a session that was still running on the daemon looked stopped, and
   sending a prompt then failed with "running". `/chat/active` listed the turn,
   but `loadSession()` only read the settled transcript and set `streaming`
   false. The background watcher long-polls and only reloads on a busy→idle
   transition, so a tab that arrived after the turn had already started never
   saw it and had no way to follow it.

## Decision

Both ends of the wire change together:

- `toWebuiMessage()` now maps `thinking` content blocks into a new
  `reasoning?: string[]` field on `SessionMessage`, in emission order.
  `fromSessionMessages()` turns each string into a `reasoning` UI block, the
  same kind the live stream appends, so `MessageItem` draws the process group
  identically whether the turn was streamed or restored. Empty thinking
  strings are omitted.

- A running turn now exposes a read-only SSE follow path. `beginTurn()` keeps
  the `WebuiTurn` object in a `runningTurnObjects` map alongside the
  `runningTurns` holder and removes it on settle. `WebuiTurn.follow(req, res)`
  attaches a subscriber that streams `runtime_info`, `session_assigned` and all
  subsequent events, but — unlike `attach()` — closing the response never
  aborts the run. `GET /chat/attach?session_id=` resolves the turn via the same
  short-id prefix match `/chat/stop` uses and streams it; 404 means the turn
  settled between the caller's `/chat/active` snapshot and the attach call.

- On `loadSession()`, the tab fetches the transcript and `/chat/active` in
  parallel. Once the transcript is available, it clears `loading` so the
  placeholder can't cover new text. If a turn for this session is listed, it
  seeds an empty assistant bubble, sets `streaming` true (so the composer
  shows Stop, not Send) and streams the run via `attachChat()`. The follow
  uses its own `attachAbortRef`,
  separate from the owning tab's `abortRef`/`requestIdRef`, so Stop or
  navigation in the follower detaches its view without killing the run. When
  the stream ends the tab reloads the transcript to pick up final text, plan
  and usage.

The `done`/`stopped` events on a followed stream run through the same
`onSseEvent` handler as a locally started turn, so settlement, notifications
and the post-turn session refresh stay consistent.

## Alternatives considered

- **Reload the transcript on every `/chat/active` change while running.**
  Rejected: the transcript only holds settled messages, so an in-flight reply
  stays invisible until the run ends. The user still sees a stopped-looking
  chat for the whole run, which is the reported defect.
- **Let the tab POST `/chat` again to re-attach.** Rejected: a new turn would
  take the per-session lock (409) or queue a duplicate prompt. Attaching must
  be a read-only operation on the existing turn.
- **Reuse the owning tab's abort controller for the follower.** Rejected: a
  follower closing its tab would abort a run it does not own. The stop
  endpoints match `request_id`, which a follower never has, so its teardown
  can only detach its own stream.
- **Add `reasoning` to the live SSE text path only and synthesize it on
  reload.** Rejected: the model's thinking content is already in the
  transcript; re-deriving or faking it would lose the real trace and diverge
  from what the terminal shows.

## Consequences

- Benefit: reopened sessions render their real thinking blocks, and a tab
  opened mid-run shows the live answer as running with a working Stop button
  that detaches just that view.
- Cost: opening a session reads `/chat/active` (one extra small request).
  [Settlement refreshes](2026-12-11-webui-subagent-polling.md) read the transcript.
  `GET /chat/attach` and the `reasoning` message field are new wire
  surface shared by the webui package and the webui daemon.
- A follower that disconnects leaves the run to its owner; only `stop` /
  `stop-all` with the owning request id actually ends it.
- Regression tests: `packages/webui/test/session-restore.test.ts`,
  `packages/webui/test/chat-usage-refresh.test.ts`,
  `packages/coding-agent/test/webui-reasoning-history.test.ts`, and
  `packages/coding-agent/test/webui-session-lock.test.ts`.
- [New chat isolation](./2026-12-09-webui-new-chats-keep-other-tabs-running.md)
  covers the first-send route and the full IDs used by restored links.
