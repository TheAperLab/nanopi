# Agent Note: A subagent child never persists its brief

Status: implemented

Ref: shinytale/agent/nanopi#993

## Problem

`pi-subagent-mini` launched a nanopi child as `nanopi --output json -p <brief>`
with no session flag when the job had no id. In an interactive (persisted) pi
session that is the common case: `job.sessionId` is never captured from the
child's JSON header — only the external CLIs (claude/codex/agy) fill
`cliSessionId`. The child therefore created a fresh session file under
`~/.nanopi/agent/sessions` and wrote the brief (the task GOAL) into it as the
first user message. That write happens at session creation, before any work, so
it landed on every exit: success, failure, timeout, and kill. The file was an
orphan — no id was ever recorded back, so `action: "continue"` refused to resume
it — while the report the caller actually wants is already archived in the
parent's session as a `subagent-job` entry.

This also supersedes [#953](2026-12-01-subagent-inherits-parent-session-policy.md):
keying the child's session policy off parent persistence only fixed ephemeral
parents (NPC/RPC/JSON). A persisted parent still leaked one orphan transcript
per child.

## Decision

`childSessionArgs(sessionId)` is the only place that decides child session
flags, and it keys off a concrete child session id, not parent persistence:

- no id -> `--no-session`, never a disk transcript;
- a real id -> `--session <id>`, and the two flags are never emitted together.

`launch()` calls it with `job.sessionId`. Because a nanopi child never sets that
field, every nanopi child today runs `--no-session`. A persisted child session
is only meaningful once the launcher actually captures the child's id from the
JSON `session` header; the function leaves that path ready without pretending
the capture exists.

## Alternatives considered

- **Keep inheriting parent persistence and capture the child's id.** The stronger
  version of the #953 rule: let persisted parents keep children on disk and make
  `continue` work by reading the session header from the child's stdout. Rejected
  for now because it needs new wire parsing and id bookkeeping to serve a resume
  path that is unused; the report already lives in the parent's archive, and every
  child pays a disk write to support a continuation nobody can start today.
- **Delete the child's session file after it exits.** Stops the leak while
  keeping the session machinery, but cleanup is unreliable on kill, timeout, and
  process-group signals, and still writes the brief to disk in the first place.

## Consequences

- No orphan `~/.nanopi/agent/sessions` files and no task GOAL persisted by a
  subagent child, in any mode and on any exit path.
- `action: "continue"` on a nanopi child keeps reporting "no child session to
  continue". That path is unchanged from before; the brief comes from the
  archived report instead. Resume needs a separate change that captures ids.
- The child's report is unchanged: it still arrives as a `subagent-complete`
  message and is archived in the parent session.

## Testing

`packages/coding-agent/test/suite/regressions/subagent-session-and-worktree.test.ts`
pins `childSessionArgs()`: no argument yields `--no-session`, an id yields
`--session <id>` with no `--no-session`. Full non-e2e suite passes via
`node ./test.mjs`.
