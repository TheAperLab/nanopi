# Agent Note: The three intermediate barrels use `export *`, with the module registry split out

Status: implemented

## Problem

Issue #1084 asked why `packages/*/src/*/index.ts` do not use `export *`. The exact glob matches three files, all in `packages/coding-agent/src`: `core/index.ts`, `modes/index.ts`, and `modules/index.ts`. They are internal barrels (none is a `package.json` `exports` entry), yet they still carried hand-maintained named lists. Like the package root before [#508](../../implemented/architecture/2026-11-05-coding-agent-root-barrel-export-star.md), a named list must be edited in two places when a source gains an export, and drifts silently when it is not.

The obstacle specific to `modules/index.ts`: its two public names (`enabledModules`, `BUILTIN_MODULES`) are declared *in the barrel itself*, not in a source file. A naive `export *` over the module factories would drop them.

## Decision

All three barrels now use one `export *` per source and nothing else:

- `core/index.ts` forwards its 10 core sources.
- `modes/index.ts` forwards its 7 mode sources.
- `modules/index.ts` is a single line, `export * from "./registry.ts"`. The registry table and `enabledModules()` moved verbatim into a new `modules/registry.ts`; the barrel now reaches them through the same wildcard as any other source.

The boundary stays where the root-barrel note put it: a name that must not be public loses `export` at its declaration. These three layers are not `package.json` entries, so the wildcard does not widen a published surface; the package root already re-exports the same underlying sources (and the root's own budget in `scripts/check-entry-graphs.mjs` still holds at 550 files, measured 498).

`BUILTIN_MODULES` remains exported from `registry.ts`. The root-barrel note's issue #517 removed it from the *package root* by dropping it from the root's explicit re-export; here it is intentionally reachable as a package-internal symbol, and the regression test `packages/coding-agent/test/root-barrel-exports.test.ts` still asserts it has no top-level `export` in any source the root re-exports directly (the root does not re-export `registry.ts`).

## Alternatives considered

**Keep the named lists, since these are internal barrels and the lists are short.** Rejected: the issue explicitly asks for `export *`, and the no-drift property applies to internal layers too — `core/index.ts` already drifted by forwarding only `CompactionResult` from `compaction/index.ts` while the root forwards all of it.

**`export *` over the module factory files and leave `enabledModules`/`BUILTIN_MODULES` out.** Rejected: both names have live callers (`main.ts`, several webui tests), so dropping them breaks the registry contract.

**Have `modules/index.ts` re-export `enabledModules`/`BUILTIN_MODULES` by name and wildcard the rest.** Rejected: the barrel would still contain a hand-maintained list, the exact failure mode being removed. Splitting the registry into its own file keeps the barrel pure.

## Consequences

- Gain: an export added to any of the 17 forwarded sources reaches its barrel without a second edit, matching the package root's invariant.
- Gain: `modules/index.ts` no longer mixes a factory list with locally declared registry code.
- Cost: these barrels now forward every export of their sources, including names no current caller uses (for example `SessionImportFileNotFoundError` from `agent-session-runtime.ts`). Since none is a published entry, this costs nothing at the package boundary; if one of these barrels later becomes an `exports` entry, it needs its own graph budget and a declaration-level audit first.
- Verified by `pnpm run check` (typecheck, entry-graph budgets, all linters) and `packages/coding-agent/test/root-barrel-exports.test.ts` plus the builtin-modules and webui-cd tests that import these barrels.
- Follow-up: `scripts/module-registry.mjs` parses `BUILTIN_MODULES` without importing the coding-agent graph. It now looks in `modules/registry.ts` first and falls back to `modules/index.ts`, so both the pre-#1084 and post-#1084 layouts build. `scripts/module-registry.test.mjs` covers the moved-table case. The contributor docs that told readers to import from `src/modules/index.ts` now point to `src/modules/registry.ts`.

Related: [the package-root decision](../../implemented/architecture/2026-11-05-coding-agent-root-barrel-export-star.md) established that the public/private boundary belongs at the declaration, not in a barrel list; this note applies the same rule to the internal layers named by #1084.
