# Agent Note: Boundary cases for output limits and retry delays

Status: implemented

## Problem

Dropping a final newline counted as hitting the line limit even for one line. Padding could exceed the entire terminal width. A 500.5 ms retry delay became 60 seconds.

## Decision

Head and tail truncation report bytes when all lines fit the line budget. TruncatedText reserves room for content before adding symmetric margins. Retry delay calculation preserves finite fractional values before applying server hints and the cap.

## Alternatives considered

Counting a trailing newline as an extra line would change line counts for every terminated file. Clipping the padded row could discard the only visible character. Rounding the configured delay before exponentiation would compound rounding errors on later attempts.

## Consequences

The terminal can lose both margins at small widths. Fractional milliseconds remain visible to retry callbacks while actual timer precision depends on the runtime.

## Testing

`packages/coding-agent/test/truncate-surrogates.test.ts` checks both directions. `packages/tui/test/truncated-text.test.ts` checks widths zero through five. `packages/ai/test/retry.test.ts` checks the first two delays.
