# Agent Note: Model generation retries transient catalog fetches

Status: implemented

## Problem

CI build `cnb-83u-1k9pr807e` failed PR #1097 with `generate-models --strict`
exiting 1 on a single `ConnectTimeoutError` (`UND_ERR_CONNECT_TIMEOUT`) fetching
the Vercel AI Gateway catalog. No code in the PR touched the generator. The
same fetch succeeded minutes later inside `pnpm run check`, and all 287 test
files passed, so the build was lost to one transient network blip.

`--strict` turns any upstream fetch rejection into a hard failure. That is the
right behavior for catalog drift and for an API that is genuinely down, but a
single connect timeout is neither. The other upstream fetches (NVIDIA NIM,
OpenRouter, models.dev) shared the same fragile one-attempt pattern.

## Decision

All upstream catalog fetches in `packages/ai/scripts/generate-models.ts` now go
through `fetchJsonWithRetry()` in `packages/ai/scripts/fetch-with-retry.ts`.
Transient failures — connect timeouts, `ECONNRESET`, `ETIMEDOUT`, abort/timeout
errors, HTTP 408/429 and 5xx — are retried up to three attempts with 1s/2s
exponential backoff. Non-transient errors, including the strict-mode schema
drift assertions, fail immediately. After three transient failures the last
error propagates, so strict mode still fails when an API is really down.

The helper takes an injected `fetchImpl`, `delayMs`, and `onRetry` so tests run
without real network or sleeps; the generator wraps it to log each retry. The
error for an upstream HTTP failure is now `UpstreamStatusError` carrying the
status, which is what the retry classifier reads.

## Alternatives considered

- **Retry the whole CI stage.** The platform can rerun a failed build, but that
  repeats dependency install plus every other check for a one-line fetch. A
  retry at the fetch that flakes is cheaper and fixes local builds too.
- **Make `--strict` ignore fetch failures.** That would hide a catalog that is
  actually unreachable and let a partial catalog ship. Retrying preserves the
  strict guarantee: persistent failures still abort.
- **Add retries inline at each call site.** Six call sites would duplicate the
  classifier, backoff, and tests, and the next upstream would likely skip it.
  One helper keeps the policy in one place.

## Consequences

- Gain: one transient blip no longer fails a model-generation build, on CI or
  locally, without weakening strict validation of persistent failures.
- Cost: a genuine outage now takes ~3s of backoff (plus connect timeouts)
  before failing, instead of failing on the first attempt.
- The "no usable image models" assertion stays in `fetchOpenRouterModels()`:
  that is content drift, not a fetch failure, and is not retried.

## Verification

- `packages/ai/test/fetch-with-retry.test.ts` covers: transient connect timeout
  then success, no retry on a non-transient error, exhaustion after three
  attempts, HTTP 502 then success, and the classifier directly.
- `packages/ai/test/generate-models-strict.test.ts` still passes, so a real
  strict schema mismatch still aborts before writing generated files.
- `pnpm run check` green (biome, typecheck, entry graphs, agent notes).
