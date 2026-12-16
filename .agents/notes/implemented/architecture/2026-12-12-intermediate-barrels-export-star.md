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

`BUILTIN_MODULES` is declared without `export` in `registry.ts` and reached by package-internal callers through a paired `export { BUILTIN_MODULES }` at the bottom of that file. The root reaches `registry.ts` through two `export *` hops (`index.ts` → `modules/index.ts` → `modules/registry.ts`), so an `export` keyword on the declaration would publish the name at the package root and undo issue #517. The paired block only serves path imports; it is the missing keyword on the declaration that keeps the wildcard from carrying the name out. `packages/coding-agent/test/root-barrel-exports.test.ts` now follows every `export *` hop before checking declarations, so a leak through an intermediate barrel fails the test.

`scripts/module-registry.mjs` parses `modules/registry.ts` for the array, not the barrel. The parser reads source because importing the registry pulls `@nanopi/pi-extra` (which a flavor may exclude) into the build; that path is part of the contract, so it moved with the table. `scripts/module-registry.test.mjs` pins the new path.

## Alternatives considered

**Keep the named lists, since these are internal barrels and the lists are short.** Rejected: the issue explicitly asks for `export *`, and the no-drift property applies to internal layers too — `core/index.ts` already drifted by forwarding only `CompactionResult` from `compaction/index.ts` while the root forwards all of it.

**`export *` over the module factory files and leave `enabledModules`/`BUILTIN_MODULES` out.** Rejected: both names have live callers (`main.ts`, several webui tests), so dropping them breaks the registry contract.

**Have `modules/index.ts` re-export `enabledModules`/`BUILTIN_MODULES` by name and wildcard the rest.** Rejected: the barrel would still contain a hand-maintained list, the exact failure mode being removed. Splitting the registry into its own file keeps the barrel pure.

## Consequences

- Gain: an export added to any of the 17 forwarded sources reaches its barrel without a second edit, matching the package root's invariant.
- Gain: `modules/index.ts` no longer mixes a factory list with locally declared registry code.
- Cost: these barrels now forward every export of their sources, including names no current caller uses (for example `SessionImportFileNotFoundError` from `agent-session-runtime.ts`). Since none is a published entry, this costs nothing at the package boundary; if one of these barrels later becomes an `exports` entry, it needs its own graph budget and a declaration-level audit first.
- Verified by `pnpm run check` (typecheck, entry-graph budgets, all linters) and `packages/coding-agent/test/root-barrel-exports.test.ts` plus the builtin-modules and webui-cd tests that import these barrels.
- Follow-up: `scripts/module-registry.mjs` parses `BUILTIN_MODULES` without importing the coding-agent graph. It reads `modules/registry.ts` where the table now lives and keeps a fallback to `modules/index.ts` for source checkouts on the old layout. `scripts/module-registry.test.mjs` covers both shapes; the contributor docs that pointed readers to `src/modules/index.ts` now point to `src/modules/registry.ts`.

Related: [the package-root decision](../../implemented/architecture/2026-11-05-coding-agent-root-barrel-export-star.md) established that the public/private boundary belongs at the declaration, not in a barrel list; this note applies the same rule to the internal layers named by #1084.
