# Agent Note: Special-token strings in transcript context estimates

Status: implemented

## Problem

Resuming a session that contained tool output quoting a model error with
`<|endoftext|>` crashed nanopi before the first turn. The footer calls
`getContextUsage()`, which runs `estimateProjectedContextTokens()` over the
whole session and counts every text fragment with `gpt-tokenizer`. That
tokenizer rejects special-token strings by default, so the literal error text
became an uncaught exception instead of a size estimate.

The text is ordinary transcript content. It must be priced for context sizing,
not interpreted as a tokenizer control marker.

## Decision

`countTextTokens()` in `packages/ai/src/utils/text.ts` calls `countTokens()`
with `disallowedSpecial` set to an empty set. All text reaching the local
estimator is therefore counted with special-token syntax treated as plain
characters, including text long enough to bypass the memoization cache. This
is the shared choke point for request sizing, context usage, compaction and
module message codecs, so one change covers every estimator path.

The change affects only local sizing. Provider requests and provider-reported
usage are untouched.

## Alternatives considered

- Catch the error in `getContextUsage()` or the footer and return `null`. That
  stops the crash at one display site but leaves request sizing, compaction
  and webui estimates throwing on the same text. It also hides the estimate
  rather than counting the content that is actually in the prompt.
- Sanitize or escape special-token strings when writing session entries. That
  changes what a transcript records and would still leave hand-edited or older
  sessions able to trigger the same failure. Nothing needs the literal text to
  be rewritten; only the tokenizer call needs a different policy.
- Use a different tokenizer with no special-token guard. That would change
  every estimate and is a much larger behavioral shift than relaxing one
  tokenizer option.

## Consequences

- Resumed sessions with tool results, model errors or user text containing
  `<|endoftext|>` and other special-token strings get a normal context
  estimate. No session rewrite is needed.
- Local token counts for such strings are based on their literal characters.
  These counts remain estimates; provider usage still wins for the settled
  prefix.
- The memoization cache is keyed by the original text, so cached and uncached
  counts now use the same policy.

## Testing

- `packages/ai/test/text.test.ts` counts `<|endoftext|>` and a pair of chat
  control strings as ordinary text. It is a regression for this defect.
