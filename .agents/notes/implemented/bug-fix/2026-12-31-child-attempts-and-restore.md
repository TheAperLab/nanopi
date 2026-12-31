# Agent Note: Child process ownership and restored job outcomes

Status: implemented

## Problem

External CLI completion referenced callbacks that the launch branch never initialized.
The built-in child could still be writing when its timeout launched the next attempt.
A missing PID in the CLI timeout path became a negative sentinel. Negating it for group
signalling could target the system's init process.

When a dependency was already settled, direct launch skipped both the failure check and
the report. Restore kept stale outcomes, reset blocked jobs to unresolved waits and
lost manual kills that had no earlier record.

## Decision

Both launch paths share the attempt deadline and completion handler. Timeout requests
termination and schedules escalation. The close event controls retry. Process tree
termination accepts integer child IDs above one within the signed PID range. Tests
replace both process creation and signalling.

The coding-agent Vitest setup also intercepts process.kill before test imports.
It rejects reserved targets 1, 0 and -1 and invalid signed PID values. The first
violation fails teardown even when a cleanup handler catches both signal errors.

All newly scheduled jobs pass through dependency resolution. A manual kill appends
its outcome even on the first attempt. Replay uses the latest valid entry per job.
Only queued work gets a new wait promise. A blocked job retains its report.
Only queued and running jobs consume slots or need shutdown signals. A blocked
dependency blocks its dependents. Restore validates dependency lists and working
directories, skips malformed records and blocks jobs missing a prerequisite.
Manual termination and shutdown record the outcome before signalling so a late
close cannot overwrite it. Only manual termination wakes dependent jobs. Shutdown
stops all pending jobs before cleaning up worktrees.
Spawn and continue normalize the task prefix once. A CLI result with
`is_error: true` fails even when the process exits successfully.

## Alternatives considered

Retrying after a fixed delay bounds latency but cannot establish that the child closed.
Reusing the first archive entry avoids duplicate notifications only when the first state
is final. An interrupted job can otherwise report the same interruption on every restart.

Blocking every negative PID would prevent integration tests from cleaning up
detached child groups. Relying on individual mocks leaves missed signal calls live.

## Consequences

An attempt may exceed its deadline while waiting for closure. Tests use fake timers and
in-memory processes so a timeout never needs a real signal target.
The test guard covers calls through the worker's process.kill. It cannot establish
ownership of a valid PID or intercept shell commands or separate Node processes.

## Testing

`packages/coding-agent/test/subagent-lifecycle.test.ts` exercises both launch paths,
dependency order, manual termination and replay. `packages/coding-agent/test/child-pid.test.ts`
checks invalid IDs with the signal and process creation APIs mocked.
