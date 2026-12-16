# Agent Note: Isolate package assets by single-file payload

Status: implemented

## Problem

A `base` and `full` bundle of the same release used the same extracted package directory. Starting base could remove the WebUI files the running full process still read. Starting a different release removed the old process's whole directory as stale.

## Decision

A single-file runtime installs the package assets in a directory keyed by version and payload digest, outside the old `standalone` cache that older releases still prune. It stages the complete tree before rename and accepts a concurrent publisher only if that exact directory is complete. It does not prune other trees on startup because it cannot tell which files a live process still uses. A supplied `NANOPI_PACKAGE_DIR` remains authoritative.

## Alternatives considered

- **Use version and SKU.** They identify the release build, but same-version rebuilds of the same SKU can still have different resources.
- **Prune by time.** It bounds on-disk use, but a long-lived WebUI can serve lazily read files after that age, and the next launch would still break it.

## Consequences

Separate bundles coexist and reuse exact warm payloads. Old trees occupy disk until removed by the user when their processes are no longer running. `packages/coding-agent/test/standalone.test.ts` checks same-version payload isolation, different versions, and warm reuse.
