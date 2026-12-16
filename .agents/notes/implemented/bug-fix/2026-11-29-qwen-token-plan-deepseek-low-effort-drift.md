# Agent Note: Qwen Token Plan DeepSeek low effort test follows catalog drift

Status: implemented

Ref: shinytale/agent/nanopi#915

## Problem

`packages/ai/test/qwen-token-plan-models.test.ts` pinned `low: null` for every Qwen Token Plan
reasoning-effort model. models.dev now advertises `low` effort for
`deepseek-v4-pro-0813` and `deepseek-v4-flash-0731` on the international, China, and Individual
Token Plan catalogs. `packages/ai/scripts/generate-models.ts` already derives `thinkingLevelMap`
from those verified options, so the generated catalog exposed `low: "low"` and CI failed with
an assertion mismatch on four cases.

## Decision

Keep the generator's metadata-driven mapping and split the test expectation: the two DeepSeek V4
models with `low` in models.dev expect `low: "low"`, while the remaining high/max models keep
`low: null`. No generator override is added; upstream metadata stays authoritative for effort
levels.

## Alternatives considered

- **Clamp the generated map back to high/max in the generator**: rejected. That would discard
  verified `low` support from models.dev and reintroduce a stale hardcoded ladder.
- **Loosen the assertion by ignoring `low`**: rejected. It would stop catching future drift in
  any direction and leave the effort contract untested for that level.
- **Remove the affected models from the test cases**: rejected. They are still active catalog
  entries and should keep coverage for thinking payload and effort levels.

## Consequences

- The four drifting cases pass and the test still pins the exact effort ladder per model.
- When models.dev changes effort metadata again, this test will fail until the expectation is
  updated to match the new verified ladder.
