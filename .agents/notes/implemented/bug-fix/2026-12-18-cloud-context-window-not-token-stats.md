# Agent Note: Cloud context shows window occupancy, not per-turn token stats

Status: implemented

## Problem

A user reported that cloud `/context` displays an input+output total instead of the model's actual context-window occupancy, and that per-turn token statistics belong under `/status`. The local `/context` breaks down window parts; the cloud one only had per-turn `chat/usage` numbers and an advertised window. Two concrete defects followed: the shared context dialog counted the current turn's `output` into "used" (output is generated this turn and only becomes input on the next turn), and cloud `/status` showed only AI credits with no token detail.

## Decision

`/context` now means context-window occupancy only. When the cloud host reports a context breakdown in its usage event, the client reads it from `usage.contextInfo`, `usage.usageInfo`, or the `copilot.contextInfo` / `copilot.usageInfo` metadata keys, and uses the host's `currentTokens` and `tokenLimit` with the system/conversation/tool split. All fields are optional and defensive. When the host reports no breakdown, the dialog falls back to the latest turn's prompt footprint — `input + cacheRead`, never `output` — against the model's advertised window. Per-turn input, output, and cache-read totals across the session move to cloud `/status`.

A host model advertising window size through the SDK-style `maxContextWindowTokens` is read as `maxContextWindow`, so model catalogs that use either spelling supply the fallback denominator.

When the host gives an occupancy total and the reported categories add up to less, the dialog adds their difference as unattributed usage. The free segment reflects the window capacity minus the total.

### Research: what the SDKs actually expose

- `@github/copilot-sdk` defines `session.metadata.contextInfo()` returning `SessionContextInfo` (`systemTokens`, `conversationTokens`, `toolDefinitionsTokens`, `totalTokens`, `limit`, `promptTokenLimit`), a `session.usage_info` event (`currentTokens`, `tokenLimit`, system/conversation/tool token fields), and `getContextAttribution()` for per-source breakdown. These are local runtime session RPCs. The AHP cloud relay only projects them when the host includes them in usage; nanopi accepts them when present and otherwise falls back.
- The OpenAI SDK's `ResponseUsage` carries `input_tokens`, `output_tokens`, `total_tokens`, and `input_tokens_details.{cached_tokens,cache_write_tokens}` plus `output_tokens_details.reasoning_tokens`. It has no context-window occupancy figure and no window limit, so nothing more precise can be derived from the API alone.

## Alternatives considered

- Show input + output + cache read as "context used", matching the API's total-token field. Rejected: output is produced by the current turn, not held in the window; counting it inflates occupancy and is the defect the user reported.
- Adopt `@github/copilot-sdk` directly to call `contextInfo()` / `getContextAttribution()`. Rejected: it needs the native Copilot runtime and targets local sessions, while nanopi's cloud chat talks to the hosted sandbox over the AHP relay. The wire fields are parsed defensively instead, so the UI upgrades automatically if the host starts projecting them.
- Derive window occupancy from OpenAI's `total_tokens`. Rejected: that is turn accounting, not the model's window, and the OpenAI SDK exposes no window-size field.
- Draw only the categories the host names. This keeps the list short, but the progress bar's free segment absorbs the unreported usage and disagrees with the total in the heading.

## Consequences

`/context` and its text report now agree on the same occupancy number, and the dialog shows the host's real breakdown when available. `/status` carries the token statistics that used to be implied by `/context`. Hosts that report neither a context breakdown nor a window limit still get the prompt-footprint estimate with an explicit note that the parts stay unattributed. `packages/coding-agent/test/cloud-context.test.ts` covers both the host-breakdown path and the fallback path plus `/status` token stats; `packages/coding-agent/test/cloud-chat.test.ts` pins parsing of the optional fields and the `maxContextWindowTokens` alias; `packages/coding-agent/test/cloud-command.test.ts` checks the rendered dialogs.
