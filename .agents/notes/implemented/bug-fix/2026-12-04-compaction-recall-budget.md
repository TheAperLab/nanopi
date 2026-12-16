# Agent Note: Build recall indexes after selecting the new cut

Status: implemented

## Problem

The compaction rewrite hook used the previous checkpoint's kept boundary. Without a previous checkpoint it could fall through to the model summarizer and replace an already-generated summary. The appendix also used one line for every replaced region, so it could grow to the size of the context it was meant to replace. Region and Key Facts recalls resolved their source entries but returned only an acknowledgement.

## Decision

The default generator hands the rewrite hook `replacedCompaction`, including the exact kept entry and existing details. That phase never calls a model. The built-in Codex summarizer applies the same index once to its own result. Third-party replacement summaries still control their own contents and do not trigger a second hook pass.

The appendix is a token-bounded, newest-first page over branch-derived `E<n>` refs. `recall_context({ ref: "list", offset })` reads omitted index pages using the same ordering and budget. Key Facts and region refs return their source text once as tool data; numbered citations keep the existing transcript insertion contract. Only the first page's metadata is attached to the checkpoint; the branch still resolves every region.

This updates the appendix and rewrite decisions in [recallable compaction refs](../feature/2026-11-17-recallable-compaction-refs.md) and preserves the single-tool contract in [one compaction module](../simplification/2026-11-27-one-compaction-module.md).

## Alternatives considered

- **Keep the full index in the system summary.** The model can pick any region without discovery, but every request pays for every historical preview.
- **Persist a separate ref lookup table.** It speeds up discovery, but duplicates transcript state across compactions. The ordinal scheme can derive the index from the same branch the model is on.
- **Run all compaction handlers after any summary.** Other modules could extend third-party summaries, but handlers written to generate text could run again. A built-in finalizer handles both built-in paths without changing that contract.

## Consequences

The next request gets the current cut's recent refs without a second completion. Older regions can take an extra tool call to find. The original JSONL format and the three ref formats remain unchanged. `packages/coding-agent/test/compaction-recall.test.ts` verifies rewrite and paging; `packages/coding-agent/test/suite/agent-session-context-recall.test.ts` checks the next faux provider request, not just the tool's acknowledgement.
