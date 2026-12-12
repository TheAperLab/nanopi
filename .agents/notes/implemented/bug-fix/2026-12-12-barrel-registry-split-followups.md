# Agent Note: Follow-ups after splitting the module registry out of the barrel

Status: implemented

## Problem

PR #1085 moved `BUILTIN_MODULES` and `enabledModules()` from `modules/index.ts` into a new `modules/registry.ts` so the barrel could be a pure `export * from "./registry.ts"`. Two things broke that the first pass missed:

1. `scripts/module-registry.mjs` parsed `modules/index.ts` by path. With the table gone, `readBuiltinModuleNames()` threw `no longer declares the BUILTIN_MODULES array`. That parser feeds `build-coding-agent-bundle.mjs` and `build-coding-agent-single-file.mjs` at startup, plus `buildconfig.test.mjs` and `module-registry.test.mjs`.
2. `BUILTIN_MODULES` was declared `export const` in `registry.ts`. The root reaches that file through two `export *` hops, so the name reappeared on the package's public entry, undoing #517. The regression test `packages/coding-agent/test/root-barrel-exports.test.ts` did not catch it because it read only the files the root names directly, not the transitive barrel chain.
3. `registry.ts` imports each module from the same directory (`./<name>/index.ts`), but `resolveModuleBundles()` only registered `../modules/<name>/index.js` and `../../modules/<name>/index.js` with the stub plugin. A flavor that disables a module missed the import, so esbuild bundled the real code into `base`/`minimal` artifacts. `pnpm run check` and `full` flavors hid it because neither disables these modules.

## Decision

`scripts/module-registry.mjs` now parses `modules/registry.ts` (with a fallback to the old barrel, landed in a concurrent commit). `BUILTIN_MODULES` drops `export` at its declaration and gains a paired `export { BUILTIN_MODULES }` for path imports. `root-barrel-exports.test.ts` follows every `export *` hop recursively before checking for leaked declarations; `module-registry.test.mjs` already pins the new parser path with a fixture whose barrel forwards only to the registry.

`resolveModuleBundles()` also registers the `./<name>/index.js` specifier emitted by `registry.ts`, next to the two older spellings, and deduplicates the set. `specifierFor()` still computes paths from a given importer root; the registry spelling is derived by passing `modules/` as that root and normalizing its `../` prefix to `./`. Callers of `specifierFor()` keep their existing arguments. `scripts/module-registry.test.mjs` pins all three spellings for flat and `src/`-nested modules.

## Consequences

- Gain: bundle and single-file builds read the table from the file that owns it; the parser path can no longer drift from the table as it did here.
- Gain: the public surface keeps `BUILTIN_MODULES` private through the full barrel chain, and the test now models how `export *` actually composes.
- Cost: the test's source walk follows `export *` edges recursively, so a future barrel cycle is skipped via a `seen` set rather than looping; that is the intended behavior for a re-export graph.
- Verified by `pnpm run check`, `node ./test.mjs`, `node --test scripts/module-registry.test.mjs`, `node --test scripts/build-modules.test.mjs`, `node --test scripts/buildconfig.test.mjs`, and `pnpm exec vitest --run test/root-barrel-exports.test.ts` from `packages/coding-agent`.

## Alternatives considered

**Keep parsing `modules/index.ts` and make the barrel re-declare the table.** Rejected: that puts a hand-maintained copy back where the refactor removed it, and a second source of truth for the module list is exactly what the parser exists to avoid.

**Leave `BUILTIN_MODULES` exported from `registry.ts` and update the test's forbidden-name list.** Rejected: that accepts the leaked public name. #517 deliberately narrowed the package root; the fix belongs at the declaration, not in an exception list.

**Revert the registry imports to `../modules/<name>/index.ts` so the old stub keys match.** Rejected: that reintroduces a barrel-relative spelling in a file that now lives beside the modules, and any future move can drift again. Generating the specifier from the module source path keeps the stub plugin tied to the file layout rather than to one importer's text.
