# Agent Note: Compaction borrows pinned request, stable refs, and a nonzero growth default

Status: implemented

Ref: shinytale/nanopi#1027

## Problem

Issue #1027 revisited what nanopi should take from `billion-context`. Four gaps remained after the
earlier review captured in [Compaction prompt keeps open objectives](../feature/2026-11-22-compaction-summary-open-objectives-and-quote-fidelity.md):

1. Recent-user retention moved the cut back by token budget, but the very first user message
   could still be summarized away, so its exact wording drifted across compactions and a provider
   could see a summary as the first user turn.
2. Key Facts `cNrN` refs were numbered from an in-memory counter in the compaction module. A
   restart or fork reset the counter, so a new checkpoint reused refs from an older one.
3. `growthGateTokens` defaulted to `0`, enabling threshold-only compaction that can summarize
   twice with almost no new context in between.
4. Truncated tool results used random-hex refs, so identical output produced a different
   model-visible placeholder each time and invalidated the provider prompt-cache prefix.

## Decision

- **Pinned original request.** `appendPinnedRequest()` adds a `## Original Request (verbatim, pinned)`
  section with the exact first user message to every finalized summary. It runs in
  `appendRecallIndex()`, the post-processing choke point shared by the Codex module and the default
  summary path, so both carry it. `stripPinnedRequest()` is called first so a rolled-forward
  `previousSummary` never accumulates duplicate copies. The section is appended outside the
  model-generated text; [quote fidelity](../feature/2026-11-22-compaction-summary-open-objectives-and-quote-fidelity.md)
  in the prompt stays as-is.
- **Stable checkpoint refs.** `nextCheckpointIndex()` counts earlier compactions on the branch that
  actually persisted facts, reading `details.facts` or (for older sessions) the `## Key Facts`
  block. `runCodexCompaction()` uses that count instead of the module-local `compactionIndex`, so
  `cNrM` stays stable across restarts, forks and reloads. Refs remain resolvable by the entry id
  already stored in each fact row; the existing `cNrN` wire format and `recall_context` tool are
  unchanged.
- **Nonzero growth default.** `growthGateTokens` now defaults to `22500`. A threshold that stays
  barely exceeded cannot trigger another summary until the post-compaction tail grew meaningfully.
  Setting `0` explicitly keeps the old threshold-only behavior. This reverses the default-on
  decision in [Opt-in compaction growth gate](../feature/2026-11-17-compaction-growth-gate.md) and
  the "stay at 0" call in the #794 review, on the issue dispatcher's request. `shouldCompact` was
  already the single gate predicate, so only the default, schema, docs and tests changed.
- **Content-addressed tool-result refs.** `storeToolResult()` derives the ref from a SHA-256 digest
  of the full text (`<label>-<first 16 hex>`), replacing random hex. Identical output yields a
  byte-stable path and placeholder. The file is written complete to a private temp file and
  hard-linked into place, so a concurrent recall cannot read a partial result; an EEXIST hit is
  reused only after its bytes match. Store permissions (0700 dir / 0600 file), the recall paging
  tool and the `isToolResultRef` shape are unchanged.

Item 4 from the same review (a nudge that offers the model candidate regions it may decline) is
still not implemented: nanopi has no such prompt surface and compaction is framework-driven, so
the earlier reasoning against it remains valid.

## Alternatives considered

- **Pin the first user at the cut point by extending `planUserRetention`.** Strongest argument: the
  entry stays in the live tail rather than being replayed from a summary. Rejected: when few user
  messages surround a large tool result, moving the cut back to the first user leaves nothing to
  summarize, `runCodexCompaction()` returns undefined, and the default path drops the pin. Putting
  the verbatim text in the summary guarantees it survives on every path.
- **Keep the in-memory `compactionIndex` counter.** Strongest argument: no extra read of prior
  summaries. Rejected: it resets on restart and forks, and the counter is per module instance, so
  two sessions in one process can emit colliding `c0rN` refs. Persisted facts are already in the
  branch and need no new schema.
- **Keep `growthGateTokens` at `0`.** Strongest argument from the earlier review: a positive gate
  can delay compaction when the window is full but the increment is small. Rejected here because
  the issue dispatcher explicitly asked to complete the nonzero default; `0` remains available to
  anyone who needs the old behavior.
- **Random refs with a stable preview, or hashing only a prefix of the output.** Weaker arguments:
  the random ref still breaks the cached prefix, and a prefix hash collides for large outputs that
  share a header. Full-content hashing plus byte verification keeps the ref honest.

## Consequences

- Every compaction summary grows by the verbatim first user message. For a long first turn this is
  a real token cost, paid once per summary, in exchange for an exact task statement and a guaranteed
  user-led replay.
- Refs from checkpoints written before this change still resolve: `nextCheckpointIndex()` reads the
  old `## Key Facts` text. A fork whose earlier checkpoints wrote facts keeps numbering from the
  shared history.
- Existing sessions resume with the growth gate on. A full window with a small increment now waits
  for more growth before the second summary; setting `growthGateTokens: 0` is the escape hatch.
- Reusing an existing tool-result file reads it back to verify the hash, so repeated identical
  truncated output trades an extra read for a stable placeholder. A file whose bytes were changed
  externally now fails loudly instead of returning wrong content.
- Tests: `packages/coding-agent/test/codex-compaction.test.ts` (pinned request, checkpoint index),
  `packages/coding-agent/test/compaction-recall.test.ts` (pinned section in the post-processing
  hook), `packages/coding-agent/test/tool-result-store.test.ts` (deterministic refs), and
  `packages/coding-agent/test/settings-manager-compaction.test.ts` (new default).
