# Agent Note: Webui context usage refresh and historical estimates

Status: implemented

Related: [context meter contract](../feature/2026-12-01-webui-context-meter.md)

The after-turn detail read is superseded by [Send WebUI usage on the settling turn](2026-12-04-webui-settled-usage-frame.md). The history estimator described below stays in use.

## Problem

A first reply left the composer usage line absent, and another turn on a loaded
session left its old context estimate on screen. `useChat` had a usage-refresh
callback and settlement flag but never connected either to the stream's terminal
events. Reloading the page was the only ordinary way to read the new totals.

Historical sessions also showed `? / window`: the detail route added context
only for the process's main runtime. It ignored both the session runtime pool
and estimates recoverable from an un-compacted transcript.

## Decision

`done` and `stopped` mark the turn settled. `done.stats` supplies the settled
turn's cost and reply metadata. The sending callback refreshes session usage
only after the stream closes, when the daemon has finished persistence. The
refresh carries the requesting generation; navigation or another send invalidates
its response, so an old session cannot populate a new view. A failed usage read
keeps the last estimate and does not raise a chat error.

The detail route first uses the session that actually owns the transcript:
the main runtime or an already-open pooled runtime. Otherwise the read-only
transcript reader resolves the recorded model from the catalog and runs
`estimateProjectedContextTokens` on the selected branch. This preserves branch
and context-edit accounting. Historical and live estimates share the same
breakdown builder, labels and wire shape.

Compacted history without an open runtime retains its unavailable result, and
an unknown model supplies no window or estimate. Empty sessions retain the
existing hidden usage line. This fix does not infer live context from cumulative
billed totals.

## Alternatives considered

- Open a runtime whenever a history view needs an estimate. This directly reuses
  `getContextUsage()`, but starts modules and retains runtime state for a read-only
  operation. The existing projection estimator supplies history's estimate
  without changing another session or starting a turn.
- Update context from `done.stats` alone. It avoids a detail request, but those
  fields sum all requests in the turn and cannot represent the next prompt,
  context edits, reserve settings or the breakdown. They remain turn accounting;
  the detail response is the context source.

## Consequences

- A completed first reply reveals usage without a page reload; resumed and
  historical sessions report context from the state available for that session.
- One detail read follows each settled local stream. Historical reads also run
  projection/token estimation and resolve workspace compaction settings, but
  do not create runtimes. There is no wire or transcript format change.
- The related feature note partially overlaps and owns display/accounting
  semantics; it links here for refresh and history routing. The existing
  session-restore thinking/follow and first-turn routing notes address separate
  defects and remain unchanged.

## Testing

- `packages/webui/test/chat-usage-refresh.test.ts` drives the actual hook
  callbacks with mocked React state/ref slots, excluding unrelated effects.
  It covers first and subsequent turns, stream-close ordering, stopped events,
  navigation races and failed reads. It is not a browser rendering test.
- `packages/coding-agent/test/webui-context-usage.test.ts` covers historical
  projection, abandoned branches, trailing messages, context edits, unknown
  models and compacted history.
- `packages/coding-agent/test/webui-session-lock.test.ts` exercises history reads
  and pooled-runtime context over HTTP, including unchanged main-session identity
  and the absence of module binding during a history read.
