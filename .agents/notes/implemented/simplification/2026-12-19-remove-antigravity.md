# Agent Note: Remove antigravity/agy support

Status: implemented

Ref: SekaiMoeAOSPDev/nanopi#1146

## Problem

Issue #1146 asked to remove all `agy`/Antigravity support. The integration reached across two packages: a built-in `antigravity` provider and Cloud Code Assist transport in `@nanopi/pi-ai`, its OAuth flow and model catalog, a `/usage` quota check and default model in `packages/coding-agent`, and `agy` as a `subagents.preferredCli` target. Build config (`buildconfig.json`, `scripts/oauth-flows.mjs`) and the generated model catalog are cross-checked against the source at build time, so a partial removal fails the build rather than silently shipping dead code. Third-party use of the Cloud Code Assist backend also violates Google's terms and can suspend accounts, which is why the feature is being dropped.

## Decision

Removal is complete across the whole chain, in lockstep:

- `@nanopi/pi-ai`: delete `src/api/antigravity.ts`, `antigravity.lazy.ts`, `antigravity-request.ts`, `api/disabled/antigravity-disabled.ts`, `auth/oauth/antigravity.ts`, `providers/antigravity.ts`. Drop the provider from `builtinProviders()`, the OAuth flow from `bundled-oauth.ts` and `auth/oauth/load.ts`, `ANTIGRAVITY_ACCESS_TOKEN` from `env-api-keys.ts`, `antigravity` from `KnownApi`/`KnownProvider`/`ApiOptionsMap` in `types.ts`, and the catalog functions from `scripts/generate-models.ts`.
- `packages/coding-agent`: delete the `antigravity` default model and `isApiIncluded` flow id, remove the `/usage` quota check plus its now-unused `agentDir` context field and the `clientHeaders` import, and remove `agy` from `PreferredCli`, `parsePreferredCli`, `buildCliArgs`, and `collectCliOutput` in `pi-subagent-mini`. `claude` and `codex` stay; their JSONL parsing is unchanged.
- Build wiring: drop the `oauth/antigravity` component, the `antigravity` entries in the `endpoint` API set and the `all`/`presets` provider sets, and the registry entry in `scripts/oauth-flows.mjs`. The generated catalog no longer emits an antigravity shard.
- Docs and tests: remove provider/login docs, the inline-completion and VS Code provider lists, the two antigravity test files, and the corresponding assertions in `build-components.test.ts`, `pi-extensions-port.test.ts`, `usage-command.test.ts`. Add `### Removed` entries to both package CHANGELOGs under `[Unreleased]`.

Historical agent notes and released CHANGELOG sections that mention antigravity are left intact: they are archival records of past decisions, not live wiring.

## Alternatives considered

- Leave `agy` as a `subagents.preferredCli` alias while dropping only the built-in provider. Rejected: the issue asks to remove all agy-related code, and the CLI adapter exists solely for those external CLIs; keeping a dangling alias would spawn a CLI the project no longer supports. `claude` and `codex` keep their adapters.
- Keep the `antigravity` wire/types markers but stub them out behind a build flag. Rejected: the generated catalog and `validateOAuthFlowRegistry` cross-check source against build config; a stubbed marker still needs a registry entry, provider set, and API set, so it would preserve exactly the maintenance surface the removal is meant to eliminate.
- Archive or rewrite the earlier antigravity agent notes. Rejected: notes are point-in-time records; rewriting them would falsify the reasoning behind #825/#985/#1031. A new note supersedes them.

## Consequences

- Breaking: `/login antigravity`, the `antigravity` provider and models, `ANTIGRAVITY_ACCESS_TOKEN`, the `/usage` Antigravity row, and `subagents.preferredCli: agy` no longer work. Existing configurations must switch providers and CLI targets. Users with an `antigravity` credential in `auth.json` will see it ignored.
- `UsageCheckContext` loses `agentDir`; `usage.ts` and `quota-guard/index.ts` no longer pass it. Other quota checks are unaffected.
- No new capability is added. The `oauth/antigravity` build component and the `antigravity` API/provider ids disappear from `buildconfig.json`; flavors that named them are not affected because they used group switches, not explicit per-id entries.
- Verified by `pnpm run check` (exit 0), `node test.mjs` (all tests), and the note verification scripts. The removed Cloud Code endpoint was not contacted.
