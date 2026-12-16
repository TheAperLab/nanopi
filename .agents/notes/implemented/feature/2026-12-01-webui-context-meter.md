# Agent Note: Webui context meter under the composer

Status: implemented

Issue: #939

Related: [`/status` 显示跨会话累计用量](2026-11-11-status-cross-session-usage-totals.md),
[context refresh and historical estimates](../bug-fix/2026-12-02-webui-context-usage-refresh.md)

## Problem

The webui's billed totals sat above the composer, while the live context
estimate was only in the TUI footer. Issue #939 asked for used/window context
text and a colored bar below the input, with the segments users can act on
listed on click. The transcript's token sum cannot answer this: it counts what
was billed across turns, not what the next request will carry.

## Decision

The daemon sends a context estimate with the session detail response. Open
sessions, including pooled runtimes, use `AgentSession.getContextUsage()`;
historical sessions use the recorded model and canonical projection estimator
without opening a runtime. Both paths use the same breakdown builder rather
than summing historical usage. The webui renders that estimate as a clickable `used / window` prefix in the muted usage
line below the composer, before cumulative tokens, cache rate and cost. The
stacked bar and per-segment breakdown live in a panel above that line; opening
it does not add height to the dock or move the todo card.

The disclosure uses native `details` / `summary`, so repeated pointer or
keyboard activation toggles the same browser-owned open state. The panel is
positioned absolutely and capped at half the keyboard-aware viewport height.
Billed totals and settled-turn accounting are siblings outside the disclosure,
so closing context details never hides cache or cost. Those calculations and
the todo card's position above the composer are unchanged.

### Wire contract

- `SessionStats.context_usage` carries `tokens`, `context_window`, `percent`,
  an optional `breakdown` of `{ key, label, tokens, color }` segments, and the
  dialog's extra rows: `message_count`, `compact_threshold`, `provider_input`.
- `ModelInfo.context_window` and `WebuiModelInfo.context_window` publish the
  active model's prompt budget. Both are optional so older daemons and older
  browsers keep working. A missing estimate prints `? / window` using the
  selected model's window when known; a mismatched window never reuses the
  previous model's estimate.
- A historical transcript without an open runtime uses its recorded model's
  catalog window. An unknown model leaves the estimate absent. A restored
  compacted transcript has no reliable estimate, so the field stays absent there.
  The `stats_unavailable` explanation stays visible outside the disclosure. Other missing estimates say they are unavailable rather than
  claiming the transcript compacted.

### Segment accounting

The breakdown uses the current session projection, not the whole transcript.
Each tagged section of the replayed system message is counted by name, so the
TUI `/context` rows — system prompt, workspace rules, workspace memory, skills
and tools definition — keep the same labels in the browser. Labels and colors
are wire data; the browser does not re-derive them. Conversation and tool
messages are sized with the compaction estimator and printed as separate rows,
matching the dialog and the reference image.

The last valid assistant usage's prompt is `provider_input`, printed as
`供应商输入`. Any amount it reports beyond the visible replay is `其他上下文`
rather than an invented category. Output reserve comes from
`settingsManager.getCompactionReserveTokens(model)`; the auto-compact threshold
is `contextWindow - reserveTokens`. Cache hit rate and Cache read come from the
billed session totals already on the wire, as they do in the dialog. The
expanded panel prints these rows in the same order as the TUI dialog and the
reference image.

The segment widths are a share of the whole bar, including reserve and free
space. They express proportion, not percentage of the context window; the
`used / window` text carries the absolute scale.

## Alternatives considered

- Reuse the existing transcript `stats` in the bar: rejected. Those tokens are
  billed over the session, so after several turns they exceed the context
  window and the bar cannot say what fits in the next request.
- Compute the breakdown in the browser from the message list: rejected. The
  session detail endpoint does not send system sections, and the browser has
  no access to the model's effective compaction reserve or the tokenizer.
- Keep a smaller breakdown than the TUI dialog: rejected. The user asked the
  webui to print what the TUI prints; omitting rows just moves the question back
  to the terminal.
- Add a separate context endpoint: rejected. The detail response already carries
  session usage and the context estimate; a second round trip would add latency
  for data the same handler can compute.
- Keep a separate always-visible context heading and bar: it makes the segment
  colors visible without a click, but adds another row above the totals. The
  requested footer puts used/window before cumulative tokens on one line, so
  the bar moves into the existing breakdown instead of being removed.
- Add a React-controlled dialog: it would support modal focus and dismissal,
  but this read-only breakdown only needs a toggle. Native disclosure keeps
  that interaction without a second open state or a new dependency.

## Consequences

- Benefit: the meter answers "how full is the context" with the same estimate
  the compaction gate uses, and the expanded rows name the sections a user can
  change through rules, skills and workspace memory. The readout and expanded
  panel now carry the same rows as the TUI `/context` dialog, so the browser and
  terminal agree on what "context" means.
- Cost: one optional field on the session detail wire and one on `/models`.
  A browser built before this change ignores them; a browser built after it
  prints an unknown estimate when paired with an older daemon.
- The breakdown runs a token estimate over the projection on every session
  detail read. It reuses the cached tokenizer and skips when `tokens` is null.

## Testing

- `packages/webui/test/context-meter.test.ts`
- `packages/webui/test/context-usage-contract.test.ts`
- `packages/webui/test/composer-usage.test.ts` renders the actual dock to check
  context-before-totals order, unchanged todo placement, native closed
  disclosure markup, detail rows, missing estimates and unchanged cache/cost.
  It does not substitute for a browser check of light/dark and mobile layout.
