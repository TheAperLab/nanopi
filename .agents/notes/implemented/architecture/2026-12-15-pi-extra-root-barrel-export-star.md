# Agent Note: The pi-extra root barrel uses `export *` per source

Status: implemented

## Problem

Issue #1116 asked why new packages had no exports in `packages/*/src/index.ts`. Five of the six packages have a source root barrel; `packages/webui` is a private Next.js app and has none. Among the five, `packages/extra` was the only one still on a hand-maintained whitelist:

```ts
export type { JudgeModelRegistry } from "./ai-judge.ts";
export { judgeWithModel } from "./ai-judge.ts";
// …81 names over 17 sources
```

The list was not curated by judgement — its header stated the rule: list a name only when a caller outside the package uses it, and ship a type with the value it describes. The rule still lost names, in the same three shapes the coding-agent root lost them before #506:

- `extension-api.ts` (the structural slices `ExtraExtensionAPI`, `ExtraInlineExtension`, …) published nothing from the root at all, while the root exported `extraInlineExtension` whose type is declared in `extension-api.ts`. A caller importing the value could not annotate it. `permission-types.ts` published only `PermissionCallInfo` and `PermissionOutcome`.
- `SandboxConfig`, `EnvProviderConfig`, `PlanCommandAnalysis`, `JudgeModel` are the parameter or return type of exported functions (`normalizeSandboxConfig`, `resolveEnvProvider`, `analyzeCommandForPlan`, `judgeWithModel`) and had no name at the root.
- `shellLabel`, `narrowsToItself`, `shellGuardHazard`, `normalizeExtraSettings`, `resolveGuardSwitch` and the other 4 guard-switch helpers were exported from their sources, tested by `packages/extra/test/`, and absent from the barrel — so a host could not reach the same predicates the tests exercise.

Nothing failed, because the only callers reach the names they need (`extraBridge`, `extraInlineExtension`, `modeEngine`, `AskBroker`, `PermissionCallInfo`).

## Decision

`packages/extra/src/index.ts` is one `export *` per source, and nothing else: 18 lines over the 18 non-barrel sources, mirroring the coding-agent root ([#506](../architecture/2026-11-05-coding-agent-root-barrel-export-star.md)) and its intermediate barrels ([#1084](../architecture/2026-12-12-intermediate-barrels-export-star.md)).

The boundary stays where those notes put it. A name that must not be public loses `export` at its declaration; the barrel stops being a place where visibility is decided. `packages/extra/test/root-barrel-exports.test.ts` pins both halves: the `export *` set equals the files in `src/` (a source added later cannot be forgotten), and no named block survives.

`export *` over sources that already forward each other is safe here: the four overlapping names are the same symbol through both paths (`PermissionCallInfo` / `PermissionOutcome` re-exported from `permission-types.ts` by `permissions.ts`, `PermissionDecision` from `types.ts`, `SandboxConfig` from `sandbox.ts`), which is what #506 settled — the same declaration is one symbol, and a *different* body under one name is TS2308 at the typecheck, not a silent drop.

The package has no entry-graph budget in `scripts/check-entry-graphs.mjs` (its root graph is small and the flavor stub replaces it entirely), so no number moved.

## Alternatives considered

**Keep the whitelist and add the missing names by hand.** Rejected: that is what the list already did — `6ebbaf951` appended `sandboxIsUnattended` to the `./sandbox.ts` block while `SandboxConfig`, the type of `normalizeSandboxConfig` added in `e9cb1b1b0`, stayed out, and no test could see the gap. The rule "list a name when a caller outside uses it" also gives every future export a second place to be forgotten.

**Widen only `extension-api.ts` and the return types the issue could be read as asking for.** Rejected: the same argument applies to `permission-types.ts` and the guard-switch helpers, and narrowing the change leaves the list in place to rot again on the next source.

**Turn the two roots that are still named lists (`packages/tui`, `packages/coding-agent`) into `export *` over whole directories.** Not done: `packages/tui/src/index.ts` states that its named list *is* the rendering contract, and the coding-agent root already enumerates its sources with `export *`. Neither has a file that publishes nothing the way `extension-api.ts` did. Whether their source lists should track new directories (coding-agent's `cloud/`, `cli/cloud-command`, `core/tool-catalog.ts`, tui's `layout.ts`, `kill-ring.ts`, `undo-stack.ts`) is a separate scope question — those are internal modules today, imported by path, and publishing them is a surface decision, not a missing export.

## Consequences

- Gain: a caller can name the type of what the root exports (`ExtraInlineExtension` for `extraInlineExtension`, `SandboxConfig` for `normalizeSandboxConfig`), and a new source in `packages/extra/src` reaches the root without a second edit.
- Gain: the barrel drops from 81 hand-listed names over 17 sources to 18 `export *` lines; the forbidden-name rule is now checkable at the declaration, as in the other roots.
- Cost: the root publishes 116 names instead of 81. Package-internal helpers that happen to be `export`ed in their source (`settings-store.ts`'s `resolveGuardSwitch`, `extension.ts`'s `narrowsToItself`) are now visible from `@nanopi/pi-extra`. They are tested from `packages/extra/test/` and have no host caller; hiding one is a one-line edit at its declaration.
- Verified by `pnpm run check` (biome, entry-graph budgets, typecheck) and `pnpm --filter ./packages/extra run test` (15 files, 179 tests including the new `packages/extra/test/root-barrel-exports.test.ts`).

Related: [the coding-agent root decision](../architecture/2026-11-05-coding-agent-root-barrel-export-star.md), [the intermediate-barrel decision](../architecture/2026-12-12-intermediate-barrels-export-star.md), [packages/extra's module design](../architecture/2026-10-12-packages-extra-modes-permissions.md).
