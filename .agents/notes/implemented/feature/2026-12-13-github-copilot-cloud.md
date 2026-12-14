# Agent Note: GitHub Copilot cloud sessions

Status: implemented

## Problem

`nanopi cloud` needs a terminal session that continues on provider-owned compute after nanopi disconnects. The model catalog and ordinary completion APIs expose model access. They do not allocate a persistent agent workspace or provide a conversation that nanopi can reopen.

## Decision

The GitHub Copilot provider uses the Mission Control sandbox API to allocate a GitHub task and environment. The API issues a short-lived Web PubSub connection and a sealed credential for the host. The terminal subscribes to the Agent Host Protocol (AHP) chat on that connection. GitHub owns the workspace and history, so `--resume` looks up the task and subscribes to its existing chat. A disconnected client reconnects with new connection credentials and a fresh snapshot. It never replays an unacknowledged prompt, which could otherwise start a second turn.

Credential order is the saved `gh` login, the model provider's device login, then GitHub tokens from the environment and netrc. Environment-provided tokens are removed from the `gh` invocation so it reads its saved login first. A new device login reuses the provider's authorization flow without exchanging it for a model token or changing model policies. The CLI captures command output privately, keeps credentials in memory, uses fixed GitHub API origins, and reports sanitized failures. Only the sealed credential is sent to the agent host.

The cloud UI mounts the same `CustomEditor` used by the local interactive mode once the hosted chat subscription is ready. During reconnect it keeps the draft and hides the composer until the new snapshot arrives. Slash completion uses the shared command matcher with cloud commands so paths from the local filesystem do not enter remote prompts.

New sessions detect the GitHub repository from the working directory. The provisioning request carries only the repository slug, so GitHub can apply the repository's policy before any checkout. A rejected binding ends setup. The host can supply the checkout during provisioning, or the client can request it on the same authorized sandbox before creating the AHP chat. `--repo` overrides discovery and `--no-repo` requests a sandbox without a checkout.

`/usage` reads the account credit counter and session usage separately. It prefers a GitHub session total and labels a fallback based on the selected session's reported turns. The task-wide SDK event view can supply a checkpoint only when the task contains one session. Account limits and model multipliers do not enter the session calculation.

## Alternatives considered

- The official Copilot SDK supplies typed cloud-session methods and a protocol client. It requires the native Copilot runtime, and the tested runtime could not create a cloud session with nanopi's then-current credential.
- Copilot CLI `--cloud` supplies a working interactive terminal. It delegates the interface and lifecycle to a separate Copilot CLI installation.
- Agent Tasks REST and MCP can submit work using documented tools. The public interfaces lack the interactive cloud sandbox subscription and chat lifecycle used here.

## Consequences

The first provider needs only Node's network primitives and can use `gh` solely for authentication. Provisioning and relay negotiation follow first-party client implementations and can change independently of the public AHP specification. Repository-bound sandboxes depend on the repository's GitHub policy. The local client can resume a task by ID without a parallel session database.

## Follow-up

- Evaluate OpenAI and Anthropic managed sessions when their credentials can be configured independently. Show a provider picker when multiple providers are signed in.
