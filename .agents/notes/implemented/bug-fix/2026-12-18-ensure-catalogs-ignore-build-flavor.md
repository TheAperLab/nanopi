# Agent Note: Regenerating catalogs must ignore the caller's build flavor

Status: implemented

## Problem

The gate added for issue #603 detects a trimmed catalog by the shard imports in
checked-in source, but its remediation re-ran the generator with the caller's
environment intact. When `NANOPI_BUILD_FLAVOR` was set, that rerun wrote the
same narrow set that caused the detection:

```
NANOPI_BUILD_FLAVOR=full node scripts/generate-models.ts --strict   # 33 shards
NANOPI_BUILD_FLAVOR=full node scripts/ensure-model-catalogs.ts      # still 33, exit 0
tsc --noEmit                                                        # 16 TS2307
```

`flavorProviderSelection` reads `NANOPI_BUILD_FLAVOR`; the `full` flavor maps to
`providerSets.presets`, 33 providers, while the checked-in source imports 49
shards. `ensure-model-catalogs` spawned `generate-models.ts --strict` with
`stdio: "inherit"` and no `env`, so the generator inherited the very flavor that
left the shards out. The gate noticed 16 missing shards, regenerated 33 again,
and exited 0. The pre-existing note
[catalog gate follows checked-in imports](2026-11-08-catalog-gate-follows-checked-in-imports.md)
covered only the detection half.

## Decision

`ensureModelCatalogs` spawns the generator with `generatorEnv()`, which copies
the caller's environment and clears `NANOPI_BUILD_FLAVOR`. An empty value makes
`flavorProviderSelection` return `undefined`, the unflavored path that writes
every built-in catalog (303 shards today), so every shard the source imports is
on disk after one rerun.

The script is split so this can be asserted without a network-dependent
integration test: `generatorEnv` and `ensureModelCatalogs` are exported, and
the top-level `process.exit` runs only when the file is executed directly
(the `import.meta.url === pathToFileURL(resolve(process.argv[1]))` guard already
used by `hydrate-model-catalog.ts`).

`BUILD_FLAVOR_ENV` is mirrored as a local constant instead of imported from
`scripts/buildconfig.mjs`: that module is plain JS with no declaration, and
importing it from a TypeScript file pulls `TS7016` into `pnpm run check` once
the test imports this script.

## Alternatives considered

- **Pass `--flavor=full`.** The `full` flavor resolves to `presets`, 33
  providers — the same narrow set. Only the absence of a flavor generates all.
- **Derive `--providers` from `findMissingShardNames`.** Those are shard
  filenames, not provider ids; mapping back needs the data directory or shard
  exports and still leaves the generator's other flavor wiring in place.
- **Import `BUILD_FLAVOR_ENV` from `buildconfig.mjs`.** It is the authoritative
  constant, but the module is untyped JS and no `.d.mts` exists. Adding one for
  two exports would be a larger surface than a documented local mirror.
- **Make the generator write stand-in shards for dropped providers instead.**
  Bundling already aliases omitted shards to `disabled/` stubs; changing the
  generator's on-disk contract would affect the narrow-catalog mode and was out
  of scope for this defect.

## Consequences

- A flavored build followed by `check`/`typecheck` now regenerates the full
  catalog on the first gate run; a second run is a silent no-op. Verified with
  `NANOPI_BUILD_FLAVOR=full`: 33 shards, then 303 after the gate, then no-op.
- No tracked config is rewritten: `recordFullProviderSet` only touches a set
  carrying the `__ALL__` marker, and the current sets are all concrete.
- The mirrored `NANOPI_BUILD_FLAVOR` string must stay in sync with
  `buildconfig.mjs`. A rename there would silently break this gate; the comment
  on the constant is the only reminder.

## Testing

`packages/ai/test/model-data-validation.test.ts`, under "regenerating a trimmed
catalog", asserts that `generatorEnv` clears the flavor while preserving every
other variable. `pnpm run check` (including `tsc --noEmit`) passes.
