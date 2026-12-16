# Agent Note: Baseten GLM text-only fix follows the generated catalog

Status: implemented

Ref: shinytale/agent/nanopi#913

## Problem

`packages/ai/test/baseten-models.test.ts` still pinned `zai-org/GLM-5.2-Fast` as the second
Baseten GLM endpoint covered by the text-only regression test. models.dev now marks that entry
deprecated, and `packages/ai/scripts/generate-models.ts` skips deprecated models, so generated
catalogs no longer contain it. Type checking failed with TS2345 at the stale `getModel()` call.
The surviving GLM 5.3 entries reported image input in models.dev, so simply retargeting the test
would have turned the text-only assertion into a vacuous check.

## Decision

Retarget the two-endpoint test to `zai-org/GLM-5.2` and `zai-org/GLM-5.3-Fast`. Extend the
Baseten generator's text-only GLM set from the two 5.2 endpoints to the surviving 5.2/5.3
entries, so models.dev's image-input claim stays overridden. The special-case now also supplies
the Baseten thinking toggle and the `none`/`low`/`high`/`max` effort ladder for 5.3, matching the
metadata of the surviving endpoints.

## Alternatives considered

- **Hand-add the deprecated 5.2 Fast entry back to the generator**: rejected. The repo's catalog
  policy is to skip deprecated models.dev entries and retarget stale references to current ids;
  hand-added metadata would freeze an id upstream has retired.
- **Change only the test to use a surviving GLM id**: rejected. The 5.3 entries currently advertise
  image input in models.dev, so the assertion would fail and removing it would lose the regression
  coverage from the original fix.
- **Extend the text-only override to every Baseten GLM entry**: rejected. Only the namespaced
  `zai-org/GLM-5.x` family has the verified text-only behavior; other GLM-hosting providers on
  Baseten are outside the original fix.

## Consequences

- The type error is gone and the text-only regression covers two currently generated endpoints.
- Baseten GLM 5.3 entries now expose the same thinking controls and text-only input metadata as the
  original 5.2 pair; if Baseten starts accepting images on one of them, the generator set must be
  narrowed again.
- Explicit model id strings are not a public API change: callers already had to use ids present in
  the generated catalog.
