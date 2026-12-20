# Agent Note: Remove all OpenCode support

Status: implemented

Ref: SekaiMoeAOSPDev/nanopi#1157

## Problem

Issue #1157 asked to remove all OpenCode-related code. The integration reached across both packages: two built-in providers (`opencode` / `opencode-go`) in `@nanopi/pi-ai`, their generated model catalogs, `OPENCODE_API_KEY` discovery, a `pi-fake-opencode` module that spoofed the official OpenCode client's headers and body, `x-opencode-*` session headers in the coding-agent attribution layer, a default model, an OpenCode Go `/usage` quota check, and a path-routed catalog base-URL helper that existed only for the OpenCode lanes. Build config and the generated catalog are cross-checked against source at generation time, so a partial removal fails the build rather than shipping dead wiring.

## Decision

Removal is complete across the whole chain, in lockstep:

- `@nanopi/pi-ai`: delete `src/providers/opencode.ts`, `opencode-go.ts`, `opencode-headers.ts`. Drop both providers from `builtinProviders()`, `KnownProvider`, env-key discovery, and the generator's models.dev provider list, thinking-level maps, transcript/compat metadata, classifier models, and the whole `opencodeVariants` catalog pass. Remove `resolveCatalogBaseUrl` from `scripts/model-data.ts` — it only served the OpenCode lanes' per-family routes — along with its dedicated test.
- `packages/coding-agent`: delete the `pi-fake-opencode` module and its registry entry. Drop `isOpenCodeModel` and the `x-opencode-*` injection from `core/provider-attribution.ts`, including the now-unused `sessionId` parameter on `getProviderAttributionHeaders` / `mergeProviderAttributionHeaders` and its two call sites. Remove the OpenCode default models, the OpenCode Go `/usage` check, `OPENCODE_API_KEY` from `--help`, and the module from buildconfig, tsconfig, biome, vitest, and the relative-import check.
- Provider adapters keep their wire-level compat handling for custom `models.json` endpoints that happen to point at the removed host: the `reasoning` → `reasoning_content` normalization, `maxTokensField: "max_tokens"`, and the Responses tool-call provider sets. Remove those provider-id checks but keep the behavior where it is generic. The `decoded body exceeds N bytes` overflow pattern is removed with the two providers; its OpenCode-specific test and wording go as well.
- MCP discovery no longer reads `~/.config/opencode/opencode.json[c]`. Its generic argv-array normalization is retained; only the OpenCode-named descriptor and comment go.
- Docs, tests, and changelogs: drop the provider lists, env-var tables, and classifier rows in both READMEs and `docs/providers.md` / `docs/models.md`, delete the OpenCode-only test files, neutralize OpenCode fixtures in shared tests, and add `### Removed` entries to both package CHANGELOGs under `[Unreleased]`.

Historical agent notes and released CHANGELOG sections that mention OpenCode are left intact: they are point-in-time records, not live wiring.

## Alternatives considered

- Keep the built-in providers but disable only `pi-fake-opencode` in build flavors. Rejected: the issue asks to remove all OpenCode-related code, and the provider/catalog/attribution chain would remain as maintenance surface. The generator cross-checks provider ids against `buildconfig.json`, so leaving stale entries would break generation anyway.
- Keep the `x-opencode-*` header injection for user-defined `models.json` entries pointed at `opencode.ai`. Rejected: with no built-in OpenCode provider, those headers are a vendor-specific special case in a generic attribution layer, and the rejected note [opencode-session-header-stays-in-coding-agent](../../rejected/architecture/2026-11-10-opencode-session-header-stays-in-coding-agent.md) already records that this duplication existed only to serve the built-in lanes.
- Rewrite or archive the earlier OpenCode notes. Rejected: they document decisions made under different requirements; a new note supersedes them without falsifying their reasoning.

## Consequences

- Breaking: `/login` was never involved (OpenCode used an API key), but the `opencode` / `opencode-go` providers, their models, `OPENCODE_API_KEY`, the OpenCode Go `/usage` row, and `--modules pi-fake-opencode` no longer work. Existing configurations must switch providers.
- `getProviderAttributionHeaders` / `mergeProviderAttributionHeaders` lose their `sessionId` argument. Other attribution headers (OpenRouter, NVIDIA NIM, Cloudflare) are unchanged.
- The generated catalog no longer emits `opencode` / `opencode-go` shards; flavors that named them use group switches, so they are unaffected.
- Verified with `pnpm run check` and `node test.mjs`. The removed provider endpoints were not contacted.
