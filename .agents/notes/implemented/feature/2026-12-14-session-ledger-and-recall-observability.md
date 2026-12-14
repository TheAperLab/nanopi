# Agent Note: Session ledger and recall observability without touching compaction

Status: implemented

Informed by `shinytale/agent/nanopi#1096` (item 6, "补短板"): the paper's retrieval-backed
compaction gains require that durable instructions survive the summary and that the model's
use of retrieval be measurable. Scope was fixed in the issue thread: do ledger separation and
recall observability; do NOT add background/asynchronous compaction, do NOT change the trigger
threshold, do NOT touch browser/computer use. The final user message narrowed it further:
compaction code must not be touched at all.

## Problem

A compaction summary is a lossy rewrite. Constraints, preferences, and corrections stated by
the user can be paraphrased or dropped, and `recall_context` re-injects replaced text but cannot
recover an instruction that was never preserved. At the same time there was no way to tell
whether the model ever called `recall_context`: the paper's 0.47→0.65 number depends on
retrieval actually being used, and nanopi had no measurement of that.

## Decision

A new built-in module `context-ledger` (`packages/coding-agent/src/modules/context-ledger/`)
implements both halves. Compaction and recall source files are untouched.

Ledger: constraints/preferences/corrections are append-only `custom` session entries
(`customType: "context-ledger"`, `{ kind, text }`). `custom` entries never enter the LLM
transcript, the compaction summary, or the `E<n>` recall numbering, so a durable instruction is
structurally unable to be summarized or renumbered. On every `before_agent_start`, the module
folds the branch's ledger entries and renders them into one replaceable system section
`context_ledger`. `diffSystemPromptSections` emits a patch only when the rendered text changes.
Corrections are appended, never edited in place; the newest statement wins on conflict and the
fold keeps the history. The inject section is budgeted (`MAX_LEDGER_INJECT_TOKENS = 2000`)
with newest-first retention, so a recent correction is never the entry that gets dropped.

Writes go through the `/ledger add <kind> <text>` command, not a model-callable tool. The user
decides what is durable; automatic extraction was explicitly rejected (see Alternatives).
`/ledger list` shows the folded entries.

Recall observability: the module observes `tool_execution_start/end` for `recall_context` and
records a `{ calls, successes, failures, refs, recentRefs, tokens }` aggregate as a
`custom` entry `context-recall-observability`, persisted only when the signature changes. On the
first observed event the watcher seeds its in-memory counters from the newest on-disk aggregate
(`readRecallStats(ctx.sessionManager.getEntries())`), and `lastSignature` is initialised from the
same snapshot, so the module factory re-running on reload/resume continues the roll-up instead
of overwriting it with a near-zero value. Nested calls (`parentToolCallId`) are ignored so a
recall issued by another tool is not counted as a model decision. `/ledger recall` prints the
counters; with `NANOPI_DEBUG=1` each event is logged to stderr. This is a read-only observer: it
never alters tool arguments or results.

## Alternatives considered

- **Background/asynchronous compaction with a soft trigger (paper's full plan).** Rejected in
  the issue thread: `appendCompaction` would race in-flight turns on session writes, plus abort
  and fallback semantics, for a latency win that does not fit a single-session TUI. Not in scope
  and explicitly reaffirmed as "压缩暂时不要动".
- **Lower the trigger threshold to 0.6 without measurement.** Rejected: the paper's score gain
  depends on the model actually calling retrieval. Without observability there is no way to
  attribute a regression. Threshold stays untouched this round.
- **A model-callable tool that writes ledger entries automatically.** Rejected. It conflicts
  with the standing decision in `rejected/architecture/2026-11-01-no-memory-system.md`: durable
  facts must be user-confirmed, and an unattended write cannot be distinguished from a wrong
  one. Compaction once wrote constraints into the summary via the model; the failure mode was
  silent loss, and automating ledger writes recreates it as silent corruption.
- **Put the ledger in `AGENTS.md` / project notes.** That layer is for facts true across
  sessions; a per-session constraint ("for this refactor, keep the API stable") does not belong
  in a versioned project file. The ledger is session-scoped and dies with the session.

## Consequences

- A ledger entry costs its text once per request in the system section, bounded at ~2000 tokens.
  A session that records hundreds of instructions will drop the oldest; the newest correction is
  always retained. The section is a structured `sections` key, so it can be replaced without
  rewriting the whole prompt.
- Observability writes one aggregate custom entry per distinct counter state (bounded by recall
  calls, which are rare), not one per call. It never enters the summary or recall index.
- Reload safety costs one `getEntries()` copy on the first event only (guarded by a `seeded` flag),
  not per call. The baseline comes from the newest on-disk aggregate, so no redundant write is
  emitted when the first event merely reproduces that state.
- The compaction and recall modules have zero diff this round; all behavior is additive through
  the module system's event and command surfaces.
- The `context_ledger` section name is a reserved prompt section key. A user prompt that sets
  `sections.context_ledger` in `before_agent_start` would be overwritten by this module; load
  order places context-ledger after builtin-commands and before the bundled extras.

## Testing

The [ledger review fixes](../bug-fix/2026-12-14-session-ledger-review-fixes.md)
record the write timing, prompt budget, and measurement contracts.

`packages/coding-agent/test/context-ledger.test.ts` covers ledger folding (including malformed
entries and corrections), budget-aware rendering, `/ledger add` parsing, recall counters with
success/failure/nested-call cases, newest-stats selection, a reload regression that seeds
persisted stats and asserts the next call continues the totals (not restarts at one), and an
integration test that asserts the `context_ledger` section reaches the provider request and
survives a compaction rewrite.
