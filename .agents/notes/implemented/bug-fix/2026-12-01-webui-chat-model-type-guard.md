# Agent Note: Webui model list drops typed chat models

Status: implemented

Ref: shinytale/agent/nanopi#929

Related: [Webui model sheet splits subscription and custom models](../feature/2026-12-01-webui-model-sheet-origin-groups.md)

## Problem

The webui model picker showed `github-copilot/auto` but none of the Codex
models from `auth.json`, even though `/config` reported `openai-codex` as
signed in and `ModelRuntime.getAvailableSnapshot()` contained every Codex
model.

`mergeModelLists()` in `packages/coding-agent/src/modes/webui/model-list.ts`
kept a model only when `"type" in model` was false. That guard was written
when a model's `type` field marked image/classifier entries and chat entries
were untyped. The unified image/classifier catalog change (`a328aa89a`) made
generated chat models carry `type: "chat"` as well. From then on, the webui
merge dropped the entire authenticated snapshot and packaged catalog. Only
untyped models survived, and the Copilot Auto virtual model is untyped. That
is why the picker rendered exactly one Copilot row.

## Decision

`mergeModelLists()` now uses `isModelType(model, "chat")` from `@nanopi/pi-ai`.
The helper treats a missing `type` as chat and an explicit `type: "chat"` as
chat, while still dropping `image` and `classifier` entries. The webui list
therefore follows the same chat-model contract as the rest of the runtime
instead of inferring type from field presence.

The regression test in `packages/coding-agent/test/webui-model-list.test.ts`
adds typed Codex and Copilot rows to the merge and asserts both survive, plus
a duplicate is deduplicated by `provider/id`.

## Alternatives considered

- Remove the type guard entirely: rejected. Generated providers also carry
  image and classifier models; without the filter the chat picker would list
  entries that `stream()` cannot serve.
- Add `type: "chat"` to virtual models: rejected. It changes virtual-model
  identity for a webui-only filter bug and would not protect the next chat
  model that legitimately carries a type.
- Special-case `type === "chat"` inline: rejected. `isModelType` already owns
  the "missing type means chat" rule; duplicating it would drift if a new
  model type appears.

## Consequences

- Benefit: every authenticated subscription provider appears in the webui
  picker again, including Codex, with subscription/custom grouping unchanged.
- Cost: none for existing integrations. A provider that deliberately marks a
  chat model with an unknown `type` string is still dropped, matching the
  runtime's model-type check.
