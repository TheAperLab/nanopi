# Agent Note: Compaction summary speaks as the same model, not a new handoff

Status: implemented

Ref: shinytale/nanopi#1027

## Problem

Both summary layers were copied verbatim from Codex and framed compaction as a handoff to a
different agent:

- the Codex-path summarization prompt asked for `a handoff summary for another LLM`;
- the stored `SUMMARY_PREFIX` opened with `Another language model started to solve this problem`;
- the codec that projects a `compactionSummary` into model context opened with
  `The conversation history before this point was compacted into the following summary`.

The shared summarization system prompt also asked what "the next model" would need. A model
resuming after compaction read its own history as a stranger's notes, which reinforced the
sense of a handoff rather than a checkpoint in the same task. Codex behaves this way on
purpose, but nanopi's dispatcher asked for the opposite: the model should know it was
compacted and continue its own work.

## Decision

Both layers now use first person. `SUMMARIZATION_PROMPT` asks for a checkpoint of the work
"you have done", `SUMMARY_PREFIX` states the task and progress are the model's own, and
`COMPACTION_SUMMARY_PREFIX` frames the projected summary as the model's earlier conversation.
The shared `SUMMARIZATION_SYSTEM_PROMPT` asks what "you will need to continue this same
task" instead of what "the next model" needs.

`stripCodexPrefix()` keeps the old handoff prefix as a recognized legacy form, so a
`previousSummary` stored by an earlier build is rolled forward without re-inheriting the
handoff narrative. The old prefix text lives only in that compatibility check. Framing
lives in the prompt/codec text; summary structure, cut points, and the recall appendix are
unchanged.

This supersedes the "codex prompts stay verbatim from openai/codex" fact in
[Codex-style default compaction](../feature/2026-10-11-builtin-commands-and-codex-compaction.md).
The other decisions in that note (hook-based port, verbatim user retention, failure-policy
fallback) still stand.

## Alternatives considered

- **Keep Codex's handoff narrative.** Strongest argument: it is the reference implementation,
  and telling the model "another agent wrote this" avoids it chasing a memory gap. Rejected:
  the dispatcher explicitly identified that narrative as the problem; nanopi wants the model
  to own the compaction, not to believe it was replaced.
- **Add a post-compaction notification message.** Strongest argument: an explicit notice leaves
  no ambiguity. Rejected here: a notice has to cross the turn boundary as a follow-up and adds
  a decision round-trip; the summary prefix is already in front of the model on the next
  request and carries the same information at no extra turn cost. The earlier nudge idea
  remains out of scope for the same reason as in
  [compaction borrows](../feature/2026-12-09-compaction-borrows-pinned-request-stable-refs-and-growth-default.md).
- **Migrate old stored summaries in place.** Strongest argument: no legacy branch in code.
  Rejected: stored summaries are append-only session history; stripping at roll-forward is
  enough and avoids rewriting session files.

## Consequences

- The next request after compaction reads a first-person checkpoint in both the Codex path
  and the default path. Prefix text is not a wire schema, so no migration is needed.
- Old sessions still compact: `stripCodexPrefix()` recognizes both prefixes, and a fresh
  summary rewrites the framing on the next checkpoint.
- Regression tests: `packages/coding-agent/test/codex-compaction.test.ts` pins the new
  prefix and strips a sample `previousSummary` built from the exact old handoff-prefix
  literal, so drift in the legacy constant or its branch fails the test;
  `packages/coding-agent/test/message-codec.test.ts` pins what the model actually sees after
  codec projection.
