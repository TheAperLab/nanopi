# Agent Note: startup session name test kills the CLI before it boots

Status: implemented

## Problem

PR #1112's check pipeline failed on one test out of 3345:

`packages/coding-agent/test/startup-session-name.test.ts:126`: `expected null to be 1`.

The helper ran the CLI child with a 10s deadline and SIGKILLed it on expiry, then
resolved with whatever `close` reported: `code = null`, `signal = "SIGKILL"`.
`code === null` is exactly the failure shape. Every other spawn-based CLI test in
`packages/coding-agent/test` has no kill deadline at all, so this was the only
file that could lose the race.

The deadline covers esbuild preload plus the whole source graph import. Locally
the child exits in ~2.5s, but the CI runner ran all 447 test files on one worker
and the child's boot has to line up with that load. It did not.

## Decision

`CLI_TIMEOUT_MS = 60_000` replaces the 10s deadline, and the timeout path now
`reject()`s with `CLI did not exit within 60000ms` instead of resolving a
`code = null` result. The test's own timeout is 90s so vitest does not cut the
child off before the helper's deadline can report.

Raising the deadline keeps the guard meaningful: a CLI that genuinely hangs
still fails the test, now with an explicit message instead of an assertion on
`null`. The `signal` assertion stays, so an actual external SIGKILL is still
visible as a failure.

## Alternatives considered

- **Drop the deadline entirely.** Other CLI spawn tests do that, but a hung
  child would then burn the whole vitest timeout (30s) with no diagnosis of
  which process was stuck.
- **Retry on `code === null`.** A retry hides the load-sensitive nature instead
  of widening the window; if 10s is too tight for CI it would still be too tight
  on a busy day, just less often.
- **Bump the global vitest `testTimeout`.** The deadline is inside the test
  helper, not vitest's, so the global value never applied here; changing it
  would slow down every unrelated timeout failure.

## Consequences

- A slow CI runner no longer turns a correct implementation into `expected null
  to be 1`.
- A real hang now surfaces the timeout message, at the cost of the test taking
  up to 60s to fail instead of 10s. That only happens when the fix is broken.
- The other four `runCli` helpers in this package still have no deadline; they
  rely on vitest's 30s timeout. Not changed here to keep the diff to the failing
  file.

## Verification

`pnpm exec vitest --run test/startup-session-name.test.ts` passes; `pnpm run
check` is green.
