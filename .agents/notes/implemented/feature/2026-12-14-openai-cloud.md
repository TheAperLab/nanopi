# Agent Note: OpenAI Codex Cloud sessions

Status: implemented

## Problem

`nanopi cloud` needs an explicit provider because GitHub Copilot and OpenAI use different cloud session APIs. The regular nanopi `openai` login authorizes the Responses API. Its token cannot start Codex Cloud or read the Codex subscription, as the [Codex usage credential boundary](../bug-fix/2026-12-04-codex-usage-credential-boundary.md) also covers.

## Decision

`nanopi auth login --provider openai --cloud` uses the existing nanopi `openai-codex` OAuth flow and credential store. The same bearer token and account ID authorize the subscription check and the OpenAI-hosted ThreadService. The service or the workspace can reject access after the local plan check passes.

`nanopi cloud --provider openai` requires a ChatGPT login with a known eligible Plus or higher plan before opening nanopi's composer and transcript. An absent login prints a sign-in command. An ineligible plan prints an upgrade message. `--env` selects a saved OpenAI environment and `--resume` reopens an existing thread. The [Copilot cloud chat](2026-12-13-github-copilot-cloud.md) uses `--provider github-copilot`, including in its printed resume command.

The wire fields follow the native HTTP/2 gRPC client from OpenAI's published Codex source. The terminal streams events and reloads stored turns and items on resume or reconnect. A failed submission is never replayed automatically because the server may already have started the turn. Closing the terminal ends its connection without interrupting the remote turn.

## Alternatives considered

- Reuse the standard `openai` OAuth login so users sign in once. Its documented token audience and scope cover Responses API calls. Cloud needs Codex-specific authorization.
- Launch the native Codex CLI. That provides the upstream interface and protocol implementation. It requires an external executable and sends the user to a second terminal interface.

## Consequences

OpenAI cloud chat runs in nanopi with its existing terminal components and stored OAuth login. Native ThreadService behavior can change independently of nanopi. Respond to cloud approval requests from the hosted session on the web.

## Testing

`packages/coding-agent/test/cloud-openai.test.ts` covers the subscription check and exercises session open, message submission, live events, history, interruption, and resume against a local HTTP/2 endpoint. `packages/coding-agent/test/cloud-command.test.ts` covers the required provider and the Copilot resume command.
