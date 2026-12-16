# Agent Note: pnpm check follows retired model IDs into current catalog

Status: implemented

Ref: shinytale/agent/nanopi#919, shinytale/agent/nanopi#921, shinytale/agent/nanopi#1064, shinytale/agent/nanopi#1090, [GitHub PR #66](https://github.com/NekoSekaiMoe/nanopi/pull/66)

Related: [Baseten GLM text-only fix](2026-11-29-baseten-glm-text-only-follows-catalog.md), [Qwen token plan effort drift](2026-11-29-qwen-token-plan-deepseek-low-effort-drift.md)

## Problem

A fresh checkout regenerates `packages/ai/src/models.generated.ts` and the per-provider
`*.models.ts` shards from live upstream catalogs (models.dev, OpenRouter, Groq, NVIDIA). The
generator drops retired model IDs, so `getBuiltinModel` / `getModel` lose those keys from their
literal union. `tsc --noEmit` (via `pnpm check` -> `pnpm run typecheck`) then failed with 57
`TS2345` errors: tests and one SDK example still called `getModel` with IDs that no longer exist
in the generated catalog.

The retired IDs and their replacements:

- `anthropic:claude-sonnet-4-5` (53 sites): budget-based reasoning tests keep their semantics by
  moving to `claude-opus-4-5` (also budget-based, no `forceAdaptiveThinking`); generic usages move
  to `claude-sonnet-4-6`. Non-catalog string references such as the large-session fixture, mock
  model objects, and Bedrock IDs are left untouched. Two `providers.test.ts` capability assertions
  (`mid-conversation system messages` and `in-context compaction` unsupported lists) were missed
  in the first pass: they use `claude-sonnet-4-5` indirectly through a typed `[provider, modelId]`
  tuple, so `tsc` accepted them but `getModel` returned `undefined` at runtime and vitest failed
  with `.toHaveProperty() ... got undefined`. Both are retargeted to `claude-sonnet-4-6` as well.
  `packages/coding-agent/test/cache-warmer.test.ts` also failed at runtime: its `budgetModel`
  was retargeted to `claude-sonnet-4-6` in the first pass, but that model uses adaptive thinking
  (`forceAdaptiveThinking: true`) and is replayable, so the test's "budget-based is not replayable"
  assertions broke. It now uses `claude-opus-4-5`, the current budget-based model that preserves
  the original semantics.
- `opencode:claude-sonnet-4-5`: OpenCode no longer lists this model. The mid-conversation
  system message test in `packages/ai/test/providers.test.ts` uses `claude-sonnet-4-6`, an
  OpenCode Anthropic Messages model that does not carry the capability flag.
- `google-vertex:gemini-2.5-flash` and `google:gemini-2.5-flash`: the former is gone from the
  Vertex catalog, so that Vertex E2E moves to `gemini-3.5-flash`. The Google provider still ships
  `gemini-2.5-flash`, so its E2E is unchanged.
- `openrouter:google/gemini-2.5-flash`: the OpenRouter catalog no longer carries it, so the
  Google-backend probes in `packages/ai/test/context-overflow.test.ts`,
  `packages/ai/test/openrouter-cache-write-repro.test.ts`, and
  `packages/ai/test/total-tokens.test.ts` use `google/gemini-3.5-flash`. The replacement keeps
  the OpenAI-completions stream path, million-token context window, and cache read/write
  coverage. Test labels follow the selected ID; Google and Vercel AI Gateway lookups retain
  their own `gemini-2.5-flash` entries.
- `groq:qwen/qwen3.6-27b`: replaced by `qwen/qwen3.8-27b` in both the test and the generator's
  `applyThinkingLevelMetadata` override; otherwise the override would silently stop applying.
- `github-copilot:kimi-k3`: models.dev marks this entry `deprecated`, so the generator skips it and
  the built-in catalog has no model to look up. Two `providers.test.ts` cases still listed it as a
  mid-conversation-system-message model and asserted it lacked tool additions; both references are
  removed with no replacement because Copilot serves no current Kimi K3 entry. The matching
  `applyOpenAICompletionsTranscriptMetadata` branch is removed too: it can never match a generated
  model. The OpenCode and Moonshot K3 assertions remain, so the tool-addition transport distinction
  stays covered.
- `zai-coding-cn:glm-4.6v`: the China Coding Plan catalog no longer carries it, so the catalog
  coverage test moves to `glm-5.3-flash` with its current metadata. `glm-5.4` has a matching API reference
  price, so both regional catalogs belong in the reference-price test rather than the zero-cost
  test. Coding Plan access is subscription-backed, but `processZaiModels` uses the exact model
  ID's API price when available and falls back to the plan entry's own price otherwise.
- The international Z.ai Coding Plan dropped the Highspeed IDs and the plan entry for
  `glm-5.2`. The remaining API entry for `glm-5.2` has different effort and tool-stream
  settings. Generator fixtures cover the GLM-5.2 plan effort overrides and the Highspeed prices.
  Payload tests supply the old plan's effort settings explicitly, while tool-stream tests use
  the current GLM-5.3 and GLM-5.4 plan entries.

## OpenAI GPT-5 family rotation (issue #1090)

The models.dev snapshot dropped the original `openai` GPT-5 family
(`gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `gpt-5-pro`). Fresh generation left
only `gpt-5-chat-latest`, `gpt-5.1`, `gpt-5.2+`, `gpt-6.x`, and two
`gpt-daybreak-*` aliases, so twelve typed lookups failed `tsc` and five
vitest cases dereferenced `undefined`.

The replacements follow the same behavior-preserving rule:

- Generic OpenAI Responses E2E probes move to `gpt-5.6-luna`: a reasoning
  model that accepts image tool results, tool calls, and `low` effort. Test
  labels and the cross-provider fixture label follow the new ID.
- The signed-in ChatGPT catalog test uses `gpt-5.6-luna` instead of
  `gpt-5-mini` in the fake plan catalog; it still proves the plan filter
  keeps only IDs the account advertises.
- The "xhigh unsupported" cases use `gpt-5.1`, whose thinking-level map has
  `xhigh: null`. The `gpt-5.1` responses request rejects the effort, so the
  assertion and the hand-built completions-model variant still exercise the
  unsupported-level path. Using a current model that maps `xhigh` would
  silently turn the test into a success-path check.
- The "off unsupported" table uses the four current responses models whose
  map has `off: null` (`gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.2-astra` and
  `gpt-6.3-astra`). The three pro models in the table already had that
  property upstream.
- The cache-warmer fixture's OpenAI model becomes `gpt-5.5`. The fixture
  overrides `promptCache` itself, and the cache functions only read that
  field plus the API kind, so the concrete ID is irrelevant to the assertion.

Plain literal strings in mock model objects, non-catalog fixtures, and
unrelated assertions keep their old GPT-5 IDs.

## Cloudflare AI Gateway Anthropic rotation (PR #1126)

models.dev dropped `anthropic/claude-sonnet-4-5` from the AI Gateway catalog, so the
`/anthropic` passthrough no longer generates `claude-sonnet-4-5` for
`cloudflare-ai-gateway`. `packages/ai/test/stream.test.ts` still looked it up through the typed
`getModel`, and `pnpm run typecheck` failed with one `TS2345`, which is the only error the PR's
check pipeline reported.

The BYOK E2E (Anthropic through the gateway's `/anthropic` endpoint, adaptive thinking with
`reasoningEffort: "high"`) moves to `claude-sonnet-4-6`: the same Sonnet line, still
Anthropic-messages with `forceAdaptiveThinking`, so the thinking assertions keep their meaning.
The `describe` title names the new ID. The stale IDs still present in
`packages/ai/test/cross-provider-handoff.test.ts` are not typed lookups (that file casts
`getModel` to `(p: string, m: string) => Model<Api> | undefined`) and only run when credentials
are present, so they are left alone rather than pulled into this diff.

## Decision

Retarget every stale typed `getModel` / `getBuiltinModel` call to a currently generated ID that
matches the original test's purpose. Where a test pinned a behavior (budget-based thinking, Groq
reasoning mapping, zero-cost coding-plan model), the replacement is chosen to preserve that
behavior rather than just being the nearest name. Generator overrides that name a retired ID are
retargeted in the same change so the override continues to apply. Plain strings that are not
catalog lookups (fixtures, literal model IDs in assertions about unrelated behavior, Bedrock ARNs)
are left alone. In the mid-conversation system message test, an unsupported entry must still
exist in the catalog. A separate existence assertion names the missing provider and model ID
before checking that the flag is absent.

## Testing

`packages/ai/test/zai-coding-plan-models.test.ts` checks the generated catalog.
`packages/ai/test/zai-coding-plan-generation.test.ts` separately exercises `processZaiModels`
through the real generator with synthetic IDs and fixed fetch responses. Both regional plans
have distinct local prices, and the China API has a conflicting reference price, so the fixture
checks exact international API matching rather than merely accepting any nonzero price.

The fixture covers absent API IDs, absent API costs, absent plan costs, zero API prices, and
highspeed IDs with and without exact API references. A paid base model must not supply its
price to a highspeed ID. The subprocess uses `--json-only`, an explicit `--providers` list,
and a temporary output directory; it does not regenerate checkout catalogs. Unexpected fetches
throw, and the test requires empty stderr so caught fetch failures cannot silently pass.

## Alternatives considered

- **Hand-add retired entries back to the generator**: rejected. The repo's catalog policy is to
  skip deprecated models.dev entries and retarget stale references to current IDs; a hand-added
  entry would freeze metadata upstream has retired and drift again on the next removal.
- **Cast IDs to `string` / loosen `getBuiltinModel` typing**: rejected. The typed union is exactly
  what catches catalog drift at type-check time; weakening it would turn a loud failure into an
  `undefined` model at runtime.
- **Delete the affected tests**: rejected. They cover real behavior (thinking payloads, response
  IDs, compaction, reasoning-level mapping) that still needs regression coverage.
- **Rely only on live zero-price model IDs**: this keeps the tests small, but an upstream API
  price can appear for any selected ID. The live assertions remain catalog checks; synthetic
  fixture coverage fixes the matching and fallback inputs independently of catalog drift.
- **Replace `claude-sonnet-4-5` only in the failing lines**: rejected where a label or assertion is
  tied to the returned model; those strings are updated with the call so the tests do not assert a
  stale ID. Strings that are independent of the catalog lookup are left untouched to keep the diff
  scoped to the failure.

## Consequences

- `pnpm check` passes on a fresh checkout: type checking sees only generated IDs, so no `TS2345`
  from retired model names. Vitest passes too: `providers.test.ts` no longer dereferences a
  missing model from the retargeted capability tuples. When Copilot retires a model without naming
  a successor, the assertion is dropped instead of pointing at a different vendor's Kimi K3: a
  different transport has different verified capabilities and would assert a fact nobody checked.
- E2E coverage that needs credentials still skips without API keys, but the selected IDs now exist
  in the generated catalogs; budget-based thinking and Groq Qwen reasoning-override coverage are
  preserved on models that still ship those behaviors.
- Future upstream removals will fail `pnpm run typecheck` the same way and require another
  retarget; this note records the current mapping and the rule for choosing replacements.
- The deterministic pricing fixture adds one generator subprocess per test-file run. It tests
  the production path without exporting private helpers or duplicating the pricing logic.
