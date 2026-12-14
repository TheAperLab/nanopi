# Agent Note: Copilot policy fallback must not expose Auto-only models

Status: implemented

The local sign-in and policy flow were superseded by [GitHub Copilot cloud sessions](../simplification/2026-12-14-copilot-cloud-only.md).

## Problem

`github-copilot/auto` was added because Free and Student accounts hide specific models from the
picker and reject direct chat requests to them. The same release kept a second path that defeats
that design: on login, nanopi posted `state: enabled` to `/models/{id}/policy` for known catalog ids
whose policy was `unconfigured`, including models from a catalog whose picker was entirely hidden.
A Free account then listed paid-looking models such as `mai-1.1-flash` and `kimi-k3` even though
Copilot's own client only offers Auto model selection.

## Decision

Policy updates at login no longer use the all-hidden Individual-account fallback list. The
fallback still fills `availableModelIds` from explicitly enabled policies, but those ids are never
pushed through `/policy`: that fallback is a read of what the account already has, not a directive
to enable more. Enterprise accounts keep the previous semantics and still enable explicit
unconfigured policies without picker flags. Auto accounts keep only the built-in
`github-copilot/auto` virtual model described in
[the Auto model note](../feature/2026-10-13-copilot-auto-model.md), which selects from the server's
`/models/session` pool.

The change is in `parseGitHubCopilotModelCatalog` in
`packages/ai/src/auth/oauth/github-copilot.ts`; `packages/ai/test/github-copilot-oauth.test.ts`
pins that an all-hidden catalog produces no policy requests while preserving the fallback ids on
the credential.

## Verification

`packages/ai/test/github-copilot-oauth.test.ts` covers both branches: an all-hidden Individual
catalog sends no `/policy` writes and keeps the enabled-policy ids on the credential, while an
enterprise catalog without picker flags still enables its explicit unconfigured policy. The full
`pnpm run check` is currently blocked by an unrelated typed-model error in
`packages/ai/test/context-overflow.test.ts`: the freshly generated OpenRouter catalog no longer
contains `mistralai/mistral-large`.

## Alternatives considered

- **Keep enabling every unconfigured known model.** This was the original workaround for accounts
  where `GET /models` omitted picker flags. It was replaced once Auto selection became the
  supported path for those accounts; it creates a picker that cannot be used and consumes the
  Copilot API rate limit during every login.
- **Disable the policy fallback entirely.** The fallback still restores models for Individual
  accounts that report enabled policies but no picker flags (issue #7672). Restricting only the
  write path keeps that read behavior.

## Consequences

- Free and Student accounts no longer see individual Copilot models; they see `auto`, which routes
  to models Copilot itself selects.
- Accounts with picker-enabled models keep the previous behavior of enabling known unconfigured
  models at login.
- Existing credentials that already stored the extra ids keep them until the next availability
  refresh; re-login or refresh now produces the corrected list.
