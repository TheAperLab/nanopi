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
Transient failures include connection timeouts, body disconnects (`UND_ERR_SOCKET`),
`ECONNRESET`, `ETIMEDOUT`, abort or timeout errors, and HTTP 408/429 and 5xx.
The helper retries up to eight attempts with 1s/2s/4s/8s/16s/32s/64s exponential backoff.
Non-transient errors, including the strict-mode schema
drift assertions, fail immediately. After the last transient failure the
error propagates, so strict mode still fails when an API is really down.

The budget is sized to outlast an upstream outage rather than one dropped
packet. PR #1106's CI (`cnb-omi-1k9sc4h2b`) exhausted the 3-attempt/33s budget
on the Vercel AI Gateway catalog twice — once in `pnpm run build`, once more in
`pnpm run check` — before the same URL answered in `test.mjs`. That outage
lasted about two minutes, far longer than the default. Eight attempts cover
it: 80s of 10s undici connect timeouts plus 127s of backoff, about 3.5
minutes.

Fetch can resolve after the headers even if the JSON body later disconnects.
Body reads use the same retry policy. JSON `SyntaxError` fails immediately even
when the response text contains `fetch failed`. The non-OK path cancels unread
bodies before the retry so a streamed error cannot occupy the only connection.

## Merge resolution with the inline retry

Two branches fixed the same strict-build timeout independently. PR #1098 (merged to `main` first) added an inline `fetchCatalogJson()` that retries only `TypeError`; this branch added the helper above. When PR #1097 merged `main` in, both implementations collided at the six call sites. This helper is kept: it is a strict superset (broader transient classification, backoff, injectable fetch for tests) and already carries its own unit tests, so the inline function was removed rather than duplicated. The strict-build regression test from #1098 (`packages/ai/test/generate-models-strict.test.ts`) is retained; its retry-log assertion was retargeted from the inline message to this helper's `onRetry` warning. The superseded inline rationale lives in [model-generation-retries-network-timeouts.md](./2026-12-14-model-generation-retries-network-timeouts.md).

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
- **Drain error bodies.** Draining could preserve the connection for reuse, but
  a server can keep streaming the error indefinitely. Cancelling lets the next
  request acquire a connection without consuming the upstream error content.

## Consequences

- Gain: one transient blip no longer fails a model-generation build, on CI or
  locally, without weakening strict validation of persistent failures.
- Cost: a genuine outage now takes ~127s of backoff plus connect timeouts
  before failing, instead of failing on the first attempt.
- The "no usable image models" assertion stays in `fetchOpenRouterModels()`:
  that is content drift, not a fetch failure, and is not retried.

## Verification

- `packages/ai/test/fetch-with-retry.test.ts` covers a transient connect timeout,
  an interrupted successful body, malformed JSON, exhaustion after the explicit
  attempt count, the eight-attempt default budget, and cancellation of a
  streaming 503 before retrying.
- `packages/ai/test/generate-models-strict.test.ts` still passes, so a real
  strict schema mismatch still aborts before writing generated files.
- `pnpm run check` green (biome, typecheck, entry graphs, agent notes).
