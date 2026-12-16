# Agent Note: `/review` renderer accepts string content from `sendMessage`

Status: implemented

## Problem

`registerReview` appends its report with `pi.sendMessage({ customType: "review-complete", content: report, ... })`, where `report` is a string. The `review-complete` renderer's `textOf()` only accepted an array of text blocks and returned `""` for any other shape. The custom message's `content` is the string `sendMessage` was given, so every successful review rendered an empty body: `if (!body) return undefined` skipped the custom renderer, the `**review · <target>**` heading and target label never appeared, and the transcript fell back to the generic custom-message row. `pi-btw` already handles both shapes in its renderer.

## Decision

`textOf()` in `packages/coding-agent/src/modules/builtin-commands/review.ts` now checks `typeof message.content === "string"` before the array path and returns the trimmed string. Array content keeps the existing text-block filter, so the same helper still covers model responses whose `content` is blocks.

## Alternatives considered

- **Change `sendMessage` to pass an array of text blocks.** That would satisfy the renderer without touching it, but the custom message type's content is deliberately a plain report string, matching `pi-btw`'s `btw` rows and the generic custom-message codec which already accepts both shapes. The renderer is the narrow place that assumed one shape.
- **Use the generic codec's projection in the renderer.** The generic codec converts strings to text blocks, but a registered `review-complete` codec owns projection and rendering separately; borrowing the codec here would couple two layers that are intentionally independent.

## Consequences

- Regression coverage: `packages/coding-agent/test/review-command.test.ts` captures the registered renderer and asserts a string-content `review-complete` message renders the report body and target heading. The test fails against the old array-only `textOf()`.
- No change to what is stored or sent to the model: the report stays a string custom message whose codec projects to nothing.
