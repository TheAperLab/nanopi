# Agent Note: Subagent children inherit the parent's session policy

Status: implemented

Ref: shinytale/agent/nanopi#953

Superseded in part by [a subagent child never persists its brief](2026-12-03-subagent-child-never-persists-brief.md): the persisted-parent branch no longer creates a child transcript.

## Problem

`pi-subagent-mini` launched every nanopi child with `--output json -p` and no
`--no-session`. In an ephemeral parent (RPC / JSON / NPC `--no-session`) the
children still wrote transcripts into `~/.nanopi/agent/sessions`. Those files
had no owner: the parent never persisted its own transcript, and the child's
session id was never captured back into the job, so nothing could resume them.

The original child launch used `--no-session`. Commit `8dba1fe93` removed it to
support `action: "continue"`, but the same commit never set `job.sessionId`
from the child's output, so `continue` already reported "no child session to
continue" for nanopi children. The result was persistent child files with a
non-functional continuation path.

## Decision

`childSessionArgs(parentPersisted, sessionId)` is the single place that decides
a child's session flags:

- ephemeral parent -> `--no-session`, never `--session`;
- persisted parent -> `--session <id>` when the job has an id, otherwise the
  default (a new file the child owns).

`launch()` derives `parentPersisted` from `ctx.sessionManager.getSessionFile()`:
an in-memory session has no file, a persisted one does. This keeps the choice
with the host that already decided session policy, instead of re-deriving it
from CLI flags or environment variables inside the module.

## Alternatives considered

- **Always pass `--no-session` again.** Restores the pre-`8dba1fe93` behavior
  and stops the orphan files, but throws away resumable child sessions for
  interactive users whose parent session is persisted and whose `continue`
  path is meant to work.
- **Detect ephemerality from `NANOPI_CODING_AGENT_SESSION_DIR` or the mode.**
  Both are indirect: `--no-session` is a CLI flag with no dedicated env var,
  and an interactive parent can still be in-memory through the SDK. The
  session manager already answers whether the parent is on disk.
- **Capture the child's session id and delete its file when the parent is
  ephemeral.** More moving parts (read the JSON header, track temp files,
  clean up on kill) for the same observable outcome: no local session.

## Consequences

- NPC / RPC / JSON runs no longer leave subagent transcripts on disk.
- Interactive persisted sessions keep per-child transcripts and the
  `continue` flag when a job has a recorded id.
- `--no-session` and `--session` are never emitted together. The CLI rejects
  that combination, so emitting both would turn every child into an immediate
  `exit 1`.

## Testing

`packages/coding-agent/test/suite/regressions/subagent-session-and-worktree.test.ts`
pins `childSessionArgs`: an ephemeral parent passes only `--no-session` even
when a stale session id is present; a persisted parent passes `--session <id>`
or no flag.
