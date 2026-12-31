# Agent Note: GitHub Copilot cloud sessions

Status: implemented

## Problem

`nanopi cloud` needs a terminal session that continues on provider-owned compute after nanopi disconnects. The model catalog and ordinary completion APIs expose model access. They do not allocate a persistent agent workspace or provide a conversation that nanopi can reopen.

## Decision

The GitHub Copilot provider uses the Mission Control sandbox API to allocate a GitHub task and environment. The API issues a short-lived Web PubSub connection and a sealed credential for the host. The terminal subscribes to the Agent Host Protocol (AHP) chat on that connection. GitHub owns the workspace and history, so `--resume` looks up the task and subscribes to its existing chat. A disconnected client reconnects with new connection credentials and a fresh snapshot. It never replays an unacknowledged prompt, which could otherwise start a second turn.

Credential order is the saved `gh` login, an existing GitHub.com device credential, GitHub tokens from the environment and netrc, then interactive device sign-in. This avoids prompting users with working environment credentials. Environment-provided tokens are removed from the `gh` invocation so it reads its saved login first. Device sign-in uses the standalone GitHub flow described in [the provider removal note](../simplification/2026-12-14-copilot-cloud-only.md). The CLI captures command output privately, keeps credentials in memory, uses fixed GitHub API origins, and reports sanitized failures. The agent host receives a sealed credential.

The cloud UI mounts the same configured composer as the local interactive mode once the hosted chat subscription is ready. The transcript uses the shared user, assistant, shell, and tool components. Tool events update the same response part from start through result, preserving their order among assistant messages. Tool rows use GitHub's inline data and local presentation code without executing the tools on the client. During reconnect the UI keeps the draft and hides the composer until the new snapshot arrives. Slash completion uses the shared command matcher with cloud commands so paths from the local filesystem do not enter remote prompts.

`/resume` searches recent tasks from GitHub and opens the selected sandbox before closing the current relay. The default GitHub task listing omits workspaceless interactive chats, so discovery queries chat tasks and repository-bound managed sandboxes. Direct task IDs and GitHub Copilot task links also work. The selected task becomes the target for automatic reconnect and credit reporting once its subscription is ready.

The cloud command table supplies both completion and dispatch. Commands available in both modes reuse their descriptions where the behavior matches. `/session` and `/status` read the hosted session and `/name` waits for the host's title update. `/retry` resumes the existing turn only when GitHub marks it resumable. When the last turn failed at model selection, an explicit `/retry` sends its prompt with the currently selected model. Commands that operate on local sessions, such as `/compact`, report that requirement when entered in a cloud chat.

`/context` reads what the online protocol actually carries: AHP `Turn.usage` (restored from the chat snapshot on resume) and `chat/usage` actions supply input, output, and cache-read tokens, plus an optional context breakdown (`currentTokens`, `tokenLimit`, `systemTokens`, `conversationTokens`, `toolDefinitionsTokens`) when the host projects it; the root-state model catalog supplies `maxContextWindow` (also read as the SDK-style `maxContextWindowTokens`) and `maxPromptTokens`. When the host reports its context breakdown, the dialog uses those real figures and the host limit. Otherwise the report compares the latest turn's prompt — input plus cache read, never this turn's output — against the model's advertised window. Per-turn token statistics (input, output, cache read) live in `/status`, not `/context`. It cannot attribute system prompt, instructions, skills, or tool definitions when the host does not report them, and says so. `/usage` keeps its credit meaning. See [cloud context ownership](../bug-fix/2026-12-18-cloud-context-window-not-token-stats.md).

`/init` and `/review` are the hosted agent's own slash commands, so the cloud table marks them passthrough: the input goes to `chat.send` unchanged and is not matched against `builtinSlashCommands()`. The local versions are not run, since they read the local repository. `/init` was never in `builtinSlashCommands()`, so it already reached `chat.send`; the passthrough entry only adds it to completion and pins the behavior in a test. `/review` is the one that changes: it used to be rejected as local-only. The OpenAI cloud table advertises the same two commands for completion and also sends them as prompts.

GitHub advertises the `!` shorthand during AHP initialization. The shared editor draws a red `>` for shell input and delivers the original command to the cloud chat. Leaving shell input restores the blue chat prompt or the yellow prompt for the host-confirmed Plan mode. The host returns the shell output preview and exit code in the terminal tool result. Model selection uses the models advertised by the cloud host or marked selectable by GitHub. The client sends explicit `auto` to reset a sticky model selection, as described in [the cloud model selection fix](../bug-fix/2026-12-14-copilot-cloud-model-selection.md).

Plan and tool approval changes use the session's mutable config schema and the server-advertised approval modes. `/yolo` selects `allow-all`. The terminal waits for the host's sequenced config response and displays the effective approval mode. State is restored from the host's snapshot on reconnect, including changes made by another client. An outstanding change is never replayed after disconnect.

New sessions detect the GitHub repository from the working directory. The provisioning request carries only the repository slug, so GitHub can apply the repository's policy before any checkout. A rejected binding ends setup. The host can supply the checkout during provisioning, or the client can request it on the same authorized sandbox before creating the AHP chat. `--repo` overrides discovery and `--no-repo` requests a sandbox without a checkout.

`/usage` reads the [account credit counter](../bug-fix/2026-12-14-copilot-cloud-account-credits.md) and session usage separately. It prefers a GitHub session total and labels a fallback based on the selected session's reported turns. The task-wide SDK event view can supply a checkpoint only when the task contains one session. Account limits and model multipliers do not enter the session calculation.

## Alternatives considered

- The official Copilot SDK supplies typed cloud-session methods and a protocol client. It requires the native Copilot runtime, and the tested runtime could not create a cloud session with nanopi's then-current credential.
- Copilot CLI `--cloud` supplies a working interactive terminal. It delegates the interface and lifecycle to a separate Copilot CLI installation.
- Agent Tasks REST and MCP can submit work using documented tools. The public interfaces lack the interactive cloud sandbox subscription and chat lifecycle used here.

## Consequences

The Copilot provider needs only Node's network primitives and can use `gh` solely for authentication. Provisioning and relay negotiation follow first-party client implementations and can change independently of the public AHP specification. Repository-bound sandboxes depend on the repository's GitHub policy. The local client can resume a task by ID without a parallel session database.

## Follow-up

- Select Copilot with `--provider github-copilot`. The [OpenAI cloud session](2026-12-14-openai-cloud.md) uses separate authentication and a different service protocol with the same nanopi message components.
- Evaluate Anthropic managed sessions when their credentials can be configured independently.
