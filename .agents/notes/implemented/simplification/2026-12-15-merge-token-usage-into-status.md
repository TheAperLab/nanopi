# Agent Note: Merge /token-usage into /status

Status: implemented

Ref: shinytale/agent/nanopi#1108

## Problem

`/status` and `/token-usage` both read the same session usage ledger. `/status` already printed the all-session `Usage totals` row, per-session token rows, and the prompt-cache hit rate; `/token-usage` printed the same all-session totals plus current-session totals by local calendar period and a per-model cost breakdown. Two commands over one ledger meant two surfaces to keep in sync on every cache or pricing change (both were touched by [the image-pricing fix](../bug-fix/2026-11-28-image-output-pricing.md) and [the unreported-cache fix](../bug-fix/2026-12-05-distinguish-unreported-prompt-cache.md)), and `/token-usage` was not even listed in `docs/slash-commands.md`.

## Decision

`/token-usage` is removed along with the `pi-token-usage` module. `/status` keeps the all-session row and gains two sections built from the current session's entries:

- `Usage by period`: today / week / month / year / all, each a summed `in` / `out` / optional `cache read` / cost line, bucketed by local calendar boundaries.
- `Usage by model`: the `getUsageCostBreakdown` rows, sorted by cost, capped at 12.

Both sections are omitted when the current session has no usage. Token and cost formatting reuses `/status`'s existing helpers (`formatTokens`, `$` to two decimals). The `[today|week|month|year|all]` and `model <name>` arguments go away with the command; `/status` has no arguments.

The module's directory, its `module/pi-token-usage` build component and bundle entry, the base/minimal false switches, and the vendored-path exclusions in `tsconfig`, `biome`, `vitest`, and the relative-import check all go with it, the same shape as [the output-compaction removal](2026-11-28-remove-output-compaction.md). `--modules pi-token-usage` is no longer a valid selector.

## Alternatives considered

- **Keep `/token-usage` and add a hint pointing at `/status`.** Rejected: both still need maintenance on ledger changes, and the hint is the only thing gained.
- **Keep the command as a thin alias for `/status`.** Rejected: the alias still reserves a name and relies on the same render path, with no way to keep the old period/model arguments that `/status`'s dialog does not have.
- **Move the per-model and per-period data into `StatusRow`s instead of sections.** Rejected: rows are label/value pairs aligned to a 16-character label column; the five period lines and up-to-12 model lines would widen the dialog and duplicate the wrapping the section block already does.

## Consequences

- `/token-usage` no longer exists. A session that remembered it sees an unknown command.
- `/status` now grows with the current session's usage: two sections of up to 18 lines, inside the existing scroller.
- The full build loses one module; base and minimal lose one false switch. The all-session ledger (`UsageLedgerIndex`, `formatUsageLedgerRow`, `Usage totals:`) is unchanged.

## Verification

- `packages/coding-agent/test/status-command.test.ts` covers period bucketing, the rendered period line, the per-model row, and that both sections are absent without usage.
- `pnpm run check` and the targeted vitest runs for `status-command`, `usage-ledger`, and `pi-extensions-port`.
