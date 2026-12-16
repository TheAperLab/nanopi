# Agent Note: model generation retries transient network failures

Status: implemented

> Superseded after PR #1097 merged `main` in: the inline `fetchCatalogJson()` described here was replaced by `fetchJsonWithRetry()` in `packages/ai/scripts/fetch-with-retry.ts`, which also covers the cases below. See [model-generation-retries-transient-fetches.md](./2026-12-14-model-generation-retries-transient-fetches.md). Kept as the historical record of PR #1098's fix.

## Problem

PR #1098's CI failed in `pnpm run build`, not in its coding-agent changes. The
strict model generator aborted when one upstream catalog connection timed out:

```
Fetching models from Vercel AI Gateway API...
Failed to fetch Vercel AI Gateway models: [TypeError: fetch failed]
  [cause]: ConnectTimeoutError ... UND_ERR_CONNECT_TIMEOUT
```

The same fetch succeeded seconds later in `pnpm run check`. One flaky network
round trip made an otherwise green build red. Each catalog fetch had exactly
one attempt: `fetch()` threw a `TypeError` on connect timeout, the wrapper
logged it, and strict mode rethrew immediately.

## Decision

`packages/ai/scripts/generate-models.ts` routes every upstream catalog fetch
through `fetchCatalogJson`, which retries `TypeError` from `fetch()` up to three
attempts. A connect timeout is a transport failure, so re-requesting the same
URL is the only recovery. HTTP error statuses, malformed JSON, and the
strict-mode data checks stay at each caller and still fail on the first try;
retrying those would hide bad data or waste time on a deterministic error.

## Alternatives considered

- Make strict mode ignore fetch failures. That would let a real outage produce
  an incomplete catalog while still reporting success, which strict mode exists
  to prevent.
- Retry the whole generator. It re-fetches every catalog, so one flaky host
  costs four more round trips and mutates generated files before the retry.
- Add a retry around `pnpm run build`. The script itself already logs a
  recoverable transport error; retrying outside it repeats successful work and
  leaves no per-fetch audit trail.

## Consequences

- A single transient timeout no longer fails strict builds; the log records
  `Fetch <url> failed (attempt n/3)` for each retry.
- A genuine outage still fails after three attempts. HTTP and data errors reach
  the caller on the first response, as before.
- `packages/ai/test/generate-models-strict.test.ts` mocks one TypeError on the
  models.dev fetch and asserts the generator proceeds past that retry point.
