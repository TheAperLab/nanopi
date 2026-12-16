# Agent Note: Collapse the two OpenAI login entries in display surfaces

Status: implemented

## Problem

OpenAI offers two official login flows: `openai` ("Sign in with ChatGPT", third-party token sharing) and `openai-codex` (first-party Codex client, "OpenAI Codex (legacy)"). Their protocols, endpoints, and stored credentials are different, but both browser callbacks bind `127.0.0.1:1455`, and both appear as separate subscription rows in the TUI `/login` selector and WebUI provider settings. Users read the duplicate rows as two ports or two accounts and asked to merge them (issue #970).

## Decision

The collapse is display-only. A shared helper in `packages/ai/src/providers/openai-auth-group.ts` treats the two OAuth provider ids as one login group:

- `getLoginProviderOptions` (TUI) and `oauthProviderInfos()` (WebUI `/config`, `/extra/oauth/providers`) replace both rows with one row whose id is `openai`, name `OpenAI`, and button label `Sign in with ChatGPT`.
- The API-key row for `openai` is untouched. Logout lists and credential storage still keep one entry per provider; no credential is migrated or deleted.
- If a build ships only `openai-codex` OAuth, its row stays unchanged. The preferred `openai` row is only substituted when that provider actually advertises OAuth. The helper takes an id accessor so provider-shaped rows from both surfaces can use it without sharing a concrete type.
- The legacy flow remains selectable through its model/provider ids and through the CLI's explicit `--provider openai-codex`; only the interactive login lists collapse it.

## Alternatives considered

- Merge the two protocols into one credential: rejected — OpenAI's token-sharing and Codex first-party OAuth use different clients, endpoints, and token exchanges, so one token cannot serve both; this was already decided in [the reauthorization note](../bug-fix/2026-10-13-openai-chatgpt-reauthorization.md).
- Delete the `openai-codex` provider: rejected — it still carries the long-context Codex models and the subscription image model used by `pi-image`.
- Hide the legacy row only when `openai` is already logged in: rejected — a fresh install would still show two rows, and the WebUI settings page needs the same collapsed view as the TUI.
- Group by display name at render time in each surface: rejected — two callers would have to agree on the rule; the shared helper keeps the TUI and WebUI contract identical.

## Consequences

- Benefit: a fresh install sees one OpenAI subscription login entry in both interactive surfaces, labelled with the current ChatGPT sign-in wording.
- Cost: the legacy OAuth flow is harder to discover from the interactive login selector; users who need it must select it by provider id in the CLI or use a Codex model. The logged-in state on the collapsed card follows the `openai` credential only, so a session authenticated only through `openai-codex` sees the card as not logged in even though Codex models work.
- Testing: `packages/coding-agent/test/oauth-selector.test.ts` asserts the TUI login options collapse and that API-key/login rows stay separate; `packages/coding-agent/test/webui-oauth-login.test.ts` asserts both WebUI OAuth endpoints omit the legacy row and show the ChatGPT sign-in label.
