# Agent Note: Compaction accepts orphan tool calls

Status: implemented

Ref: shinytale/agent/nanopi#946

## Problem

`prepareCompaction()` threw `Compaction range messagesToSummarize splits tool calls from their results (calls: call_...|fc_...; results: none)` on sessions whose transcript contained tool calls with no result entry anywhere. The guard introduced in `4eeee157d` checked that every call in the range had a result *inside the same range*. That is stricter than the actual invariant: a result that never landed in the transcript is not split across the boundary, and the provider request builder already synthesizes a `No result provided` result for it. A call with no result therefore blocked compaction for the rest of the session.

The ID shape in the report (`call_*|fc_*`) comes from the OpenAI Responses adapter, but the defect is provider-independent: any assistant message ending in `toolUse` whose result is absent triggers it.

## Decision

`assertToolPairsNotSplit()` compares the range against everything outside it instead of demanding that the range be self-contained. It throws only when a call in the range has its result in the rest of the projection, or a result in the range has its call in the rest. Calls or results that are alone in the whole projection are orphans and pass.

For a normal cut, the rest is the kept tail. For a split turn, history is checked against the turn prefix and the prefix is checked against history plus the kept tail. The error message is unchanged, so a genuine boundary split still reports the same diagnostic.

## Alternatives considered

- **Synthesize missing tool results when preparing the summary range.** Would make the summary text mention results the model never produced, and the request layer already repairs the real transcript. The check need not manufacture data it is only reading.
- **Keep the self-contained guard and skip compaction when a call lacks a result.** Turns a recoverable transcript state into a permanent compaction deadlock; the exact failure this note fixes.
- **Weaken the check to only look for results without calls.** That would miss a split where the call is in the range and the result is kept, which is the case that produces an inconsistent next request.

## Consequences

- Compaction no longer fails on sessions with orphan tool calls, including transcripts replayed across providers where the adapter normalizes IDs.
- A genuine call/result split across the cut still throws, preserving the invariant from `4eeee157d`.
- The check does not repair or drop orphans; it only stops treating them as boundary errors. Provider request construction continues to synthesize their results.

## Verification

- `packages/coding-agent/test/compaction-tool-result-boundary.test.ts`: sweeps keep-token budgets over sessions with `call_*|fc_*` calls and no results (no throw), and over sessions with complete pairs (no split across the range).
- `node ./test.mjs`: full non-e2e suite passes.
- `pnpm run check`: passes with no warnings.
