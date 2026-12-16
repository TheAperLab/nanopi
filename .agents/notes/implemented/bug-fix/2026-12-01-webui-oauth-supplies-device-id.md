# Agent Note: Webui OAuth login supplies a stable device ID

Status: implemented

## Problem

The webui's `/extra/oauth/login` called `ModelRuntime.login` without `LoginOptions.getDeviceId`. Sign in with ChatGPT needs that UUID as its `ext_agent_host_id`; the CLI and TUI both pass it, so browser logins alone failed before authorization with "Sign in with ChatGPT requires a device ID (UUID) for this installation". The legacy `openai-codex` provider does not need the ID, which made the two webui login buttons behave differently.

## Decision

The webui reads the installation ID from the session's `SettingsManager.getOrCreateDeviceId()` and passes it as `getDeviceId` to `ModelRuntime.login`, matching the CLI and TUI. The manager persists the generated UUID in the global settings, so a later login or reauthorization in the same installation uses the same agent host.

## Alternatives considered

- Drop the device-ID requirement from Sign in with ChatGPT: rejected. OpenAI binds its issued client ID to a stable agent host; removing the ID breaks the documented registration and reauthorization protocol.
- Generate a UUID in the webui server per flow: rejected. It would create a new OpenAI agent host on every login, forcing a fresh dynamic registration and defeating reauthorization.

## Consequences

- Benefit: Sign in with ChatGPT can start from the webui, and consecutive logins use the same installation ID.
- Cost: the webui now reads and, on first login, writes a UUID in the global settings. The legacy provider is unchanged.
- Testing: `packages/coding-agent/test/webui-oauth-login.test.ts` drives two real webui login flows and asserts both receive the same UUID-shaped device ID.
