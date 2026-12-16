# Agent Note: Webui model sheet splits subscription and custom models

Status: implemented

Related: [Webui model list drops typed chat models](../bug-fix/2026-12-01-webui-chat-model-type-guard.md)

## Problem

The webui model sheet rendered one flat list. Models reached through a browser
`/login` (subscription providers such as Codex and ChatGPT) and models the user
added in `models.json` were interleaved, so a short custom-model list was buried
in a long packaged catalog. Issue #926 asked for the two origins to become
separate, collapsible groups.

## Decision

`/models` marks every row with `is_custom`. The flag is true when the row's
provider id appears in `ModelConfig.getProviderIds()`, i.e. the provider is
declared in `models.json`. The webui derives that set from
`ModelRuntime.getConfigProviderIds()` on each request so an account added
through the settings page is classified without a restart.

`ModelSheet` splits rows on `is_custom` into `订阅模型` and `自定义模型`.
Each section has its own fold state; the section holding the active model starts
open so a selection is never hidden on open. Thinking effort and run mode stay
below the two groups, unchanged.

### Wire contract

- `packages/webui/src/lib/api.ts` `ModelInfo.is_custom` is required. Any other
  producer of a `/models` row must send it.
- The backend writes the same field in `WebuiModelInfo` in
  `packages/coding-agent/src/modes/webui/webui-server.ts`; it is a classification
  of the provider, not a capability or availability signal.

## Alternatives considered

- Classify by OAuth subscription (`isUsingSubscription`): rejected. A provider
  reachable with a plain API key from `models.json` is still a custom model to
  the user, and a built-in provider overridden in `models.json` should follow
  the file. The issue asks where the model was configured, not how it authenticates.
- Compute the split entirely in the browser from `provider_type`: rejected.
  `provider_type` is the runtime provider id and cannot tell a built-in preset
  from a user-defined entry that reuses the same id. The server is the only
  caller that reads `models.json`.

## Consequences

- Benefit: the model sheet keeps the short, user-edited list separate from a
  potentially long subscription catalog, and the active model is always visible.
- Cost: one required field on the `/models` wire shape. A browser built before
  this change ignores the extra field and keeps its flat list until reload;
  a browser built after it classifies a missing field as subscription, which only
  misplaces rows when paired with an older daemon.
