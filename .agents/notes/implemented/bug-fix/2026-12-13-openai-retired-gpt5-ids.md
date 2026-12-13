# Agent Note: Restore original GPT-5 ids dropped by models.dev

Status: implemented

## Problem

`packages/ai/scripts/generate-models.ts` builds the gitignored model catalogs from live `models.dev/api.json`. Upstream removed the `gpt-5`, `gpt-5-mini`, `gpt-5-nano`, and `gpt-5-pro` entries from its OpenAI catalog, so a fresh checkout generated catalogs without them. Every `getModel("openai", id)` referencing those ids then failed type checking, and two runtime tests failed at once:

- `packages/ai/test/openai-responses-compat.test.ts`: `getModel()` returned `undefined`, producing `Cannot read properties of undefined (reading 'compat')`.
- `packages/ai/test/openai-chatgpt-catalog.test.ts`: the signed-in account catalog expected `gpt-5-mini` in the filtered result; the id was gone from the built-in catalog, so only `gpt-5.5` remained.

This is upstream catalog drift, not a defect in the Anthropic tool-name change of PR #1092. PR #1092's description already called out the same drift as a local-only workaround.

## Decision

The generator's existing `missingOpenAiModels` list keeps the four original GPT-5 IDs recognizable wherever callers still reference them. The list only adds an entry when the provider and ID are absent from models.dev. OpenAI's standard API shut down these IDs on December 11, 2026. [OpenAI deprecations](https://developers.openai.com/api/docs/deprecations)

The fallback context window is 400,000 for all four IDs. The output limit is 128,000 for GPT-5, Mini, and Nano. The Pro entry uses the catalog's existing 128,000 output cap. The entries set `thinkingLevelMap.off` to `null` through `applyThinkingLevelMetadata()`. `packages/ai/test/openai-retired-model-ids.test.ts` mocks an upstream catalog without these IDs and checks the generated limits and thinking settings.

## Consequences

- Gain: a fresh checkout generates the same ids regardless of what models.dev does, so type checking and the referencing tests pass without editing 20 test files.
- Gain: the guard keeps the catalog authoritative when models.dev restores an id; no duplicate or override of live metadata.
- Cost: four id definitions with pricing/limits live in the generator and need updating only if OpenAI's offering for those ids changes. The values match the historical GPT-5 tiers (GPT-5 $1.25/$10, Mini $0.25/$2, Nano $0.05/$0.4, Pro $15/$120 per million input/output tokens).
- Verified by `pnpm run check`, `node ./test.mjs`, and `pnpm exec vitest --run test/openai-retired-model-ids.test.ts` from `packages/ai`. The regression test was confirmed to fail with the generator reverted to `HEAD`.

## Alternatives considered

**Retarget the stale IDs in the affected tests to current models.** Current IDs suit tests that exercise generic behavior. Tests for these fallback entries still need to cover GPT-5-specific metadata, and callers that use the old IDs with compatible endpoints still read the catalog.

**Commit the generated catalogs so drift cannot remove ids.** Rejected: the catalogs are gitignored by design and regenerated on every build; adding a checked-in copy duplicates thousands of entries and reintroduces the two-sources-of-truth problem the generator exists to avoid.

**Add a special-case in `getModel()` to synthesize missing ids.** Rejected: that hides the catalog gap from every other consumer and would need duplicated metadata outside the generator; the fix belongs where the catalog is built.
