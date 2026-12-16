# SDK

`@nanopi/pi-coding-agent` embeds nanopi in a Node.js or Bun process. It provides direct TypeScript access to the agent, sessions, tools, models, and resources used by the command-line application.

Use the SDK for in-process TypeScript integration. For a language-independent or isolated subprocess, see [CLI Integration](cli-integration.md).

```typescript
import { createAgentSession } from "@nanopi/pi-coding-agent";

const { session } = await createAgentSession();

try {
  await session.prompt("What files are in the current directory?");
  console.log(session.getLastAssistantText());
} finally {
  session.dispose();
}
```

This uses the working directory, discovered resources, stored settings, and configured credentials. `prompt()` resolves when the run finishes.

The [complete minimal example](../examples/sdk/01-minimal.ts) also streams text events. All [SDK examples](../examples/sdk/) are typechecked with the repository.

<a id="session-management"></a>

## Session lifecycle

`createAgentSession()` creates an `AgentSession`. The session owns one conversation, its model and tools, queued messages, compaction state, and module registry.

Read current state through `session.messages`, `session.model`, `session.thinkingLevel`, `session.systemPrompt`, and `session.getActiveToolNames()`.

`session.systemPrompt` is read-only and returns the current effective system prompt, including changes that have not yet been sent to the model. Tool changes are declared to the model before the next request.

<a id="sessionmanager-api"></a>

### Session storage

Sessions are persistent by default. `SessionManager` owns the persisted or in-memory entry tree and tracks its active leaf. Branching changes that leaf without deleting abandoned branches. When nanopi reconstructs model context, the manager selects the active branch and applies compaction.

`SessionManager` is authoritative for finalized model context. Restore external history by constructing the session with a manager containing those entries. Assigning `session.agent.state.messages` does not replace persisted context.

Use an in-memory manager when the host does not want session files:

```typescript
import { createAgentSession, SessionManager } from "@nanopi/pi-coding-agent";

const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
});
```

See the checked [sessions example](../examples/sdk/11-sessions.ts) for creating, opening, continuing, listing, and forking sessions. [Session File Format](session-format.md) defines the persisted JSONL contract, and [Message Types](message-types.md) defines transcript values. For exact methods and signatures, use the exported TypeScript declarations or [`session-manager.ts`](../src/core/session-manager.ts).

`cwd` selects the workspace used for project resource discovery, context files, session grouping, and built-in tool paths. Pass it explicitly when the target differs from `process.cwd()`.

`session.dispose()` aborts active work, invalidate nothing (modules are static), disconnects from the agent, and removes event listeners. Call it when the session is no longer needed.

`AgentSessionRuntime` adds `newSession()`, `switchSession()`, `fork()`, and `importFromJsonl()`. Each operation replaces the active `AgentSession` and recreates services for the target working directory.

After a runtime replacement, subscriptions belong to the old `AgentSession` and must be rebound. See the [session runtime example](../examples/sdk/13-session-runtime.ts).

## Prompting

`prompt()` handles module commands and expands file-based prompt templates before ordinary user messages enter the agent. For an accepted agent run, it resolves after the run finishes, including automatic retries.

A prompt sent while the session is already streaming must specify whether it should steer the current run or follow it. Calling `prompt()` without that choice rejects rather than guessing.

A steering message enters after the current assistant turn and its tool calls. A follow-up enters after the current run finishes its pending work. `steer()` and `followUp()` expose those behaviors directly and return `"queued"` if the input was queued (including after a module transformed it), or `"handled"` if a module consumed it.

`abort()` stops the active operation and waits for the session to become idle. `waitForIdle()` waits without aborting it.

## Subscribing to events

Subscribe before prompting when the host needs streamed output:

```typescript
const unsubscribe = session.subscribe((event) => {
  if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});

try {
  await session.prompt("Explain this repository");
} finally {
  unsubscribe();
}
```

Session events report message updates, tool execution, queues, compaction, retries, and run lifecycle changes.

`message_end` contains the authoritative completed message. `agent_end` marks the end of one low-level agent run, but automatic recovery or queued work can still follow.

Use `agent_settled` when the host needs to know that nanopi will not continue automatically.

## Configuring a session

Without overrides, the factory creates a `ModelRuntime`, file-backed `SettingsManager`, persistent `SessionManager`, `DefaultResourceLoader`, and the configured default tools.

Each boundary can be supplied explicitly:

- `modelRuntime`, `model`, `thinkingLevel`, and `scopedModels` control model access and selection.
- `settingsManager` supplies merged settings or an in-memory configuration.
- `sessionManager` supplies persistent or in-memory conversation history.
- `resourceLoader` supplies modules, skills, prompt templates, and context files.
- `tools`, `noTools`, `excludeTools`, and `customTools` control the active tool set.

Use `DefaultResourceLoader` when you want standard discovery with selected overrides. Supply a custom `ResourceLoader` when the host owns resource storage and discovery completely.

<a id="build-flavors"></a>

### Build flavors

A published package and a source checkout carry every built-in module. Bundled
builds may carry fewer (the root `buildconfig.json` flavors): each module is a
`module/<name>` component, and the CLI passes `enabledModules()` (the modules the
build carries) to the resource loader. Build-side helpers are exported too:
`isBuildComponentEnabled("webui")` for a component switch, `isBashOnlyBuild()`
for the shell-tools-only flavor, and the module list itself as `BUILTIN_MODULES`.
`enabledModules()` and `isBashOnlyBuild()` describe the running build, so guard
code that assumes a tool or module is present.

Two full-flavor features carry their own component: `cloud` (the `nanopi cloud`
subcommand and its `auth login --cloud` sign-in) and `inline-completion` (the
`src/inline-completion/` source behind the webui server's `POST /completions`
route, used by the VS Code extension). Both
are on in `full` and off in `base` and `minimal`; a build without them answers
"not included in this build" instead of shipping the cloud chat, its relay and
gRPC clients, and the GitHub credential readers. Ask
`isBuildComponentEnabled("cloud")` before offering a cloud entry point.

<a id="modules"></a>

### Modules

Modules are the only extension mechanism: pass `SessionModule` objects (`{ name, factory }`, where the factory receives a `ModuleApi`) to `DefaultResourceLoader` via the `modules` option, or compose them in your own entry point with `createAgentSession({ modules })`. Nothing is loaded from disk; the built-in modules (run modes, compaction, the bundled extras) are compiled in.

There is no loader to call and no path to drop a file into, so a module runs only when your code imports it:

```typescript
import type { SessionModule } from "@nanopi/pi-coding-agent/modules";

const myModule: SessionModule = {
	name: "my-tool",
	factory: (nanopi) => {
		nanopi.registerTool(myTool);
		nanopi.on("before_agent_start", (event) => ({
			systemPrompt: `${event.systemPrompt}\n\nPrefer ripgrep over grep.`,
		}));
	},
};
```

```typescript
// In the app that creates the session:
const { session } = await createAgentSession({ modules: [myModule] });
```

- The factory receives `ModuleApi`: `on()` over the documented events, plus `registerTool`, `registerCommand`, `registerFlag`, `registerProvider`, `registerVirtualModel`, `sendMessage`, `exec`, `getSettings`, `setModel`, and the rest of the session surface. `ModuleApi` is composed from eight surfaces, so a module can declare the ones it uses (`SessionModule<ModuleCommandsSurface>`) instead of taking all of them; see [Declare the surfaces a module uses](modules.md#declare-the-surfaces-a-module-uses).
- To extend the CLI itself rather than an embedding app, put the module in `.agents/extensions/` or `.nanopi/extensions/` (both load at startup when the project is trusted, no build step; see [Modules from disk](modules.md#modules-from-disk)) or import it from `src/modules/registry.ts` to compile it in; see [Repo-local modules](configuration.md#repo-local-modules). The bundled module list is `BUILTIN_MODULES` from `@nanopi/pi-coding-agent`.
- The full guide - what a module can register, the event set, and what it cannot do - is [Modules](modules.md).
- Import what a module needs from the two narrow subpaths, not the package root: `@nanopi/pi-coding-agent/modules` for the contracts (`SessionModule`, `ModuleApi`, events, `isToolCallEventType`, tool types) and `@nanopi/pi-coding-agent/ui` for rendering (`Theme`, `getMarkdownTheme`, components). See [Which entry point to import](modules.md#which-entry-point-to-import).
- `--modules a,b` narrows the compiled-in list for one run; it cannot add a module the binary does not carry.

See [Programmatic modules](../examples/sdk/06-modules.ts) for a runnable example, and the focused examples for [models](../examples/sdk/02-custom-model.ts), [tools](../examples/sdk/05-tools.ts), and [full control](../examples/sdk/12-full-control.ts).

## Examples

| Example | Purpose |
|---|---|
| [Minimal](../examples/sdk/01-minimal.ts) | Create, prompt, observe, and dispose a session |
| [Custom model](../examples/sdk/02-custom-model.ts) | Select a model and thinking level |
| [System prompt](../examples/sdk/03-custom-prompt.ts) | Replace or append to the system prompt |
| [Skills](../examples/sdk/04-skills.ts) | Discover, filter, and add skills |
| [Tools](../examples/sdk/05-tools.ts) | Select built-in tools and their working directory |
| [Modules](../examples/sdk/06-modules.ts) | Register tools and event handlers in code |
| [Context files](../examples/sdk/07-context-files.ts) | Add or replace project instructions |
| [Prompt templates](../examples/sdk/08-prompt-templates.ts) | Add file-style prompt templates |
| [Credentials](../examples/sdk/09-api-keys-and-oauth.ts) | Configure credential and model storage |
| [Settings](../examples/sdk/10-settings.ts) | Supply file-backed or in-memory settings |
| [Sessions](../examples/sdk/11-sessions.ts) | Control session persistence and restoration |
| [Full control](../examples/sdk/12-full-control.ts) | Replace default discovery and state services |
| [Session runtime](../examples/sdk/13-session-runtime.ts) | Replace the active session safely |

<a id="exports"></a>

## Resources

- [Choose a Model](models.md) covers model selection and compatible endpoints; [Providers](providers.md) covers credentials and provider-specific setup.
- [Configuration](configuration.md) explains normal discovery and settings; [Settings](settings.md) lists every setting.
- [Sessions and Context](sessions.md) explains session behavior; [Session Format](session-format.md) defines persisted entries; [Message Types](message-types.md) defines shared transcript values.
- [Skills](skills.md) and [Prompt Templates](prompt-templates.md) document resources supplied through a `ResourceLoader`; modules are code-time only.
- [CLI Integration](cli-integration.md) covers print, JSON, and RPC alternatives to an in-process SDK integration.
