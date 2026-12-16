# Agent Note: Send WebUI usage on the settling turn

Status: implemented

## Problem

After `done` or `stopped`, the sending tab fetched the full session JSON to read two statistics fields. The server scanned and serialized historical messages again even when the runtime that owned the turn was open.

## Decision

The turn sends a `session_usage` SSE frame after its prompt settles and before closing the stream. It contains the live session's context and billing totals, not the per-turn cost in `done.stats` and not a transcript. Both local and attached tabs can consume the frame. The hook's generation check still rejects late events after navigation; absence of a frame leaves its last estimate in place.

This replaces the settled client refresh in [WebUI context usage refresh](2026-12-02-webui-context-usage-refresh.md). The detail route is still the source for a history load.

## Alternatives considered

- **A stats-only GET.** It could reuse the exact former timing and help a detached client, but an attached client already has a stream tied to the correct runtime. A separate lookup needs another trip and session resolution.
- **Reuse the `done.stats` counters.** Those counters include the requests made during the turn and are not the next prompt's context occupancy. They stay separate so the UI does not mistake spend for context size.

## Consequences

An ordinary send no longer reloads history for stats. The snapshot uses the owning runtime's entry usage metadata at settlement so counting old bills does not hydrate cold message bodies. Replay still loads the historical transcript when requested. `packages/webui/test/chat-usage-refresh.test.ts` tests the no-fetch and generation behavior; `packages/coding-agent/test/webui-subagent-stream.test.ts` checks the actual SSE frame over loopback.
