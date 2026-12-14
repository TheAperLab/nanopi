# Agent Note: Copilot Auto routes models beyond the packaged catalog

Status: implemented

The local router was superseded by [GitHub Copilot cloud sessions](../simplification/2026-12-14-copilot-cloud-only.md).

## Problem

`github-copilot/auto` selects a physical model from the Copilot session's
`available_models`. Routing only accepted ids present in the packaged catalog,
so a newly added pool model such as `mai-code-2-flash` produced "no models known
to this catalog" until a new nanopi build regenerated the catalog. A Free
account cannot pick the model directly either, so the subscription was unusable
in that window.

## Decision

The Auto session pool is the authority for which models an account may route
to. When the pool names an id the packaged catalog does not have,
`copilot-auto.ts` builds a conservative in-memory `Model`: the API is inferred
the same way the catalog generator infers Copilot APIs, reasoning is off, and
limits are small so compaction and overflow recovery stay safe. The host
`ModelRuntime` publishes the model through `registerDiscoveredModel`, and
`resolveModel` looks it up through the runtime's `getModel`. A packaged catalog
entry with the same id always wins, so once the catalog catches up its real
metadata replaces the fallback. Discovered models are process-local and are
never added to the picker; users keep selecting the `auto` virtual model.

The change is in `packages/coding-agent/src/core/copilot-auto.ts` and
`packages/coding-agent/src/core/model-runtime.ts`. The regression test is in
`packages/coding-agent/test/copilot-auto.test.ts`.

## Alternatives considered

- **Add `mai-code-2-flash` to the generator's `missingCopilotModels`.** This
  fixes one id but the same failure repeats with every future Copilot model.
  The session already reports the live pool; a hardcoded catalog patch adds a
  second source of truth that ages immediately.
- **Fail with a clearer "update nanopi" message.** This is the old behavior
  with better wording. It still leaves the account unable to use Auto until a
  release ships, which is the actual defect.
- **Prompt the user to configure the model in `models.json`.** Free accounts
  have no direct model access, so a manually configured physical model cannot
  bypass Copilot's `model_not_supported` rejection. It also shifts a server-side
  membership fact onto the user.

## Consequences

- New Auto pool models are usable in the same session, with conservative token
  limits until the packaged catalog learns their real metadata.
- An id the server advertises but does not actually support still reaches the
  chat endpoint; the resulting provider error follows the normal retry path.
- Cost accounting for a discovered model starts at zero until a cached catalog
  entry with the same id exists.
