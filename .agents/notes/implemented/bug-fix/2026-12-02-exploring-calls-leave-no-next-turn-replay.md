# Agent Note: Exploration calls leave no next-turn replay rows

Status: implemented

Ref: shinytale/agent/nanopi#931

## Problem

pi-ui folds `read`/`ls`/`grep`/`find` calls into an "Exploring" group. A
finished call is drawn twice: once as an inline tool row at call time, and once
as a `pi-ui-exploring` custom message emitted from `tool_result` with
`deliverAs: "nextTurn"` ([subagent-widget.ts](../../../packages/coding-agent/src/modules/pi-ui/src/subagent-widget.ts)).
The queued rows land after the user's next prompt and before the agent answers,
so a block of purple `Read …` / `List …` lines reads as part of the new message.

The first two fixes for #931 only filtered `SKILL.md` reads, then all reads.
`ls`/`grep`/`find` kept replaying; the user then reported `List /tmp` after the
prompt, so the issue was not resolved.

## Decision

`installExploringBlock` no longer registers a `tool_result` handler. It only
settles the live "Exploring" block on `agent_settled` and on a subagent report.
The inline rows from [tools.ts](../../../packages/coding-agent/src/modules/pi-ui/src/tools.ts)
are the single transcript record for every exploration call.

`EXPLORING_MESSAGE_TYPE` and `exploringHistoryRenderer` stay registered so
sessions that persisted a `pi-ui-exploring` message before this change still
render that row flat instead of inside a `[pi-ui-exploring]` panel.

This supersedes [the read-only filter note](../../archived/bug-fix/2026-12-01-read-history-rows-do-not-replay.md).

## Alternatives considered

- **Filter `ls`/`grep`/`find` like the earlier `read` filter.** Rejected: it
  leaves a per-tool allowlist that has to be edited each time an exploration
  tool is added; the delayed row is never wanted, so remove the producer.
- **Hide every inline tool row, keep only the replay.** Rejected: the user
  wants the agent's normal inline rows; only the block before the answer is
  noise, and dropping the inline row loses the in-place record.
- **Suppress rows only before the first assistant message of a run.** Rejected:
  the rows are queued into the next run and are indistinguishable from that
  run's own rows by render time without changing the delivery contract.

## Consequences

- No `Read …` / `List …` / `Search …` row appears between a new user message
  and the agent's answer.
- The inline tool row at call time and the live "Exploring" block remain.
- Old sessions with persisted `pi-ui-exploring` messages still render them;
  no migration deletes them.
- `packages/coding-agent/test/pi-ui-exploring-group.test.ts` pins that no
  `tool_result` replay handler is installed and no custom message is delivered.

