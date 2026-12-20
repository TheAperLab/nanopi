# Settings Reference

This reference lists user-configurable settings, their types, defaults, and purposes. Project settings override agent-directory settings. Resource lists are combined. See [Configuration](configuration.md) for file locations and trust behavior.

Add `"$schema": "https://raw.githubusercontent.com/NekoSekaiMoe/nanopi/main/packages/coding-agent/schemas/settings.schema.json"` to `settings.json` for editor validation and completion.

## Model and thinking

<a id="model-cycling"></a>

| Setting | Type | Default | Description |
|---|---|---|---|
| `defaultProvider` | string | Automatic | Startup AI provider. |
| `defaultModel` | string | Automatic | Startup model ID. |
| `defaultThinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` | `"medium"` | Startup thinking level. |
| `modelThinkingLevels` | object | None | Per-model startup thinking levels keyed by exact `provider/modelId`. |
| `thinkingBudgets` | object | Built-in budgets | Token budgets for `minimal`, `low`, `medium`, `high`, `xhigh`, and `max` thinking levels. |
| `enabledModels` | `string[]` | All available models | Model patterns used for startup selection and model cycling. Uses the same format as `--models`. |
| `hideThinkingBlock` | boolean | `false` | Hide thinking blocks in the transcript. |
| `showCacheMissNotices` | boolean | `false` | Show notices for significant cache misses, successful cache warming, compaction usage, and provider recovery. |
| `cacheWarming` | `"off" \| "streaming" \| "idle"` | `"streaming"` | Keep eligible provider prompt caches warm during active runs or, with `"idle"`, between runs. Global setting only. |

Cache warming runs only when the model declares a cache lifetime and nanopi estimates at least $0.05 in avoided cache-miss cost. Refresh usage counts toward session totals but does not enter model context. `/session` shows the next decision; extensions can override it with `cache_warming_decision`. See [Prompt Cache Lifetimes](models.md#prompt-cache-lifetimes).

See [Choose a Model](models.md) for model selection and thinking controls.

## Interaction

| Setting | Type | Default | Description |
|---|---|---|---|
| `steeringMode` | `"all" \| "one-at-a-time"` | `"one-at-a-time"` | How queued steering messages are delivered. |
| `followUpMode` | `"all" \| "one-at-a-time"` | `"one-at-a-time"` | How queued follow-up messages are delivered. |
| `externalEditor` | string | `$VISUAL`, `$EDITOR`, then platform default | Command opened by the external-editor keybinding. |
| `doubleEscapeAction` | `"tree" \| "fork" \| "none"` | `"tree"` | Action for double Escape with an empty editor. |
| `treeFilterMode` | `"default" \| "no-tools" \| "user-only" \| "labeled-only" \| "all"` | `"default"` | Initial filter used by `/tree`. |
| `defaultProjectTrust` | `"ask" \| "always" \| "never"` | `"ask"` | Fallback project-trust behavior. **Can only be set in agent-directory settings.** |

## Tools

| Setting | Type | Default | Description |
|---|---|---|---|
| `defaultTools` | `string[]` | `read`, `bash`, `edit`, `write` | Tools enabled at startup. Plain names replace the defaults; `+name` adds a tool and `-name` removes one. An empty array disables all built-in tools but not extension or SDK tools. |

Available built-in tools are `read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, and `ls`. `defaultTools` can also name extension tools registered inactive.

A list of only `+name` and `-name` entries changes the inherited selection instead of replacing it. For example, this enables `grep` next to the default tools:

```json
{
  "defaultTools": ["+grep"]
}
```

This replaces `bash` with `powershell` and enables `grep`: `["-bash", "+powershell", "+grep"]`. Project settings apply on top of user settings: a project list with only `+name` and `-name` entries changes the user's selection, and a project list with a plain name replaces it. In one list, plain names form the selection, and `+name` and `-name` then apply in order.

A runtime reload enables tools newly added to `defaultTools`. It does not disable tools removed from it or re-enable unchanged tools you turned off. `--tools` with plain names, `--no-tools`, and `--no-builtin-tools` override `defaultTools`, also on reload.

CLI tool options override this setting for one invocation. `--tools` with only `+name` and `-name` entries changes the resolved `defaultTools` selection instead, for example `nanopi --tools +grep`. On a runtime reload, these entries apply to the reloaded setting too, so a tool removed with `-name` stays removed. See [Command Line](cli.md#tools).

### Tool output

| Setting | Type | Default | Description |
|---|---|---|---|
| `toolOutput.maxBytes` | number | `51200` | Bytes a tool result keeps; whichever of `maxBytes` and `maxLines` is hit first cuts it. |
| `toolOutput.maxLines` | number | `2000` | Lines a tool result keeps. Applies to `read`, `bash`, and `powershell`; `grep`, `find`, and `ls` cap matches and entries with their own limits. |

Both limits are read when the built-in tools are built, so a change takes effect on the next session or
runtime reload. `read`, `grep`, `find`, and `ls` keep the head of the result; `bash` and `powershell`
keep the tail. Truncation never touches history: results already in the session stay as they were sent.

The full output is not lost at a smaller limit. `read`, `grep`, `find`, and `ls` save it to the
tool-result store and name a ref `recall_tool_result` can page through, `bash` writes it to a temp file
named in the result, and `ctx.executeTool()` callers still get up to 1MB in `structuredContent.output`.
Set both values lower to spend fewer tokens per tool call at the cost of extra recall round trips:

```json
{
  "toolOutput": { "maxBytes": 8192, "maxLines": 200 }
}
```

Values below 1 or non-integers fall back to the default instead of emptying every result.

### Modules

| Setting | Type | Default | Description |
|---|---|---|---|
| `modules.hotReload` | boolean | `false` | Watch disk-module directories and reload changed files at idle. Global setting only. |
| `modules.disabled` | `string[]` | None | Module names skipped at startup. A named built-in or disk module never runs its factory. |

For example, this keeps LSP and subagents out of every session without changing the binary:

```json
{
  "modules": {
    "disabled": ["pi-lsp-mini", "pi-subagent-mini", "todo-lite"]
  }
}
```

`--modules` narrows the build's set for one run and cannot enable a module named here. A project-local list survives project trust; disabling a module removes its tools and commands for that session. See [Modules](modules.md) for the built-in names.

### Subagents

| Setting | Type | Default | Description |
|---|---|---|---|
| `subagents.preferredCli` | `"nanopi" \| "claude" \| "codex" \| "agy" \| "codebuddy-code" \| "devin" \| "opencode" \| "atomcode"` | `"nanopi"` | CLI a subagent spawn starts. |
| `subagents.modelInNanoPi` | string | Session model | Model id (`provider/modelId`) a nanopi subagent child runs. |

The two are mutually exclusive: `modelInNanoPi` names a nanopi child, and an external CLI brings its own model. Setting both makes a spawn fail with a message naming the conflict. Unset `preferredCli` runs a nanopi child started with `--model`; naming an external CLI sends the brief the way that CLI expects it and relays only its final answer. `claude-code`, `antigravity`, `cbc`, and `codebuddy` are accepted as aliases for `claude`, `agy`, and `codebuddy-code`; an unknown value is ignored and the spawn runs nanopi.

## Sessions and context

| Setting | Type | Default | Description |
|---|---|---|---|
| `sessionDir` | string | Agent session directory | Session storage directory. Relative paths resolve from the working directory. `NANOPI_CODING_AGENT_SESSION_DIR` and `--session-dir` override this setting. |

### Compaction

| Setting | Type | Default | Description |
|---|---|---|---|
| `compaction.enabled` | boolean | `true` | Enable automatic compaction. |
| `compaction.reserveTokens` | number | `16384` | Free context tokens below which auto-compaction starts. |
| `compaction.keepRecentTokens` | number | `20000` | Recent tokens retained without summarization. |
| `compaction.growthGateTokens` | number | `22500` | Additional context tokens required since the last compaction before auto-compaction runs again. Set to `0` to disable the gate and keep threshold-only behavior. |
| `compaction.inContext` | boolean | `false` | Generate summaries inside the cached conversation on verified models when that is cheaper. See [In-context compaction](compaction.md#in-context-compaction). |
| `compaction.modelOverrides` | object | None | Per-model token settings keyed by exact `provider/modelId`. |

<a id="per-model-compaction-overrides"></a>

Compaction token values must be non-negative safe integers. Each value resolves independently from the matching model override, then the ordinary compaction setting, then the built-in default. Project and user objects merge before model lookup.

See [Compaction Reference](compaction.md) for trigger, summarization, and validation behavior.

### Branch summaries

| Setting | Type | Default | Description |
|---|---|---|---|
| `branchSummary.reserveTokens` | number | `16384` | Tokens reserved when summarizing branch history. |
| `branchSummary.skipPrompt` | boolean | `false` | Skip the branch-summary prompt and default to no summary. |

## Terminal and display

| Setting | Type | Default | Description |
|---|---|---|---|
| `quietStartup` | boolean \| `"header"` | `false` | `true` hides the startup header. `"header"` keeps the header (version and key hints) but hides the model scope line. |
| `editorPaddingX` | number | `0` | Horizontal editor padding from 0 to 3 cells. |
| `outputPad` | `0 \| 1` | `1` | Horizontal transcript padding for messages, tool output, `!` command output, and summary blocks. |
| `autocompleteMaxVisible` | number | `5` | Visible autocomplete entries, from 3 to 20. |
| `showHardwareCursor` | boolean | `false` | Use the terminal cursor instead of nanopi's drawn cursor. nanopi still positions it for input methods. |
| `terminal.showImages` | boolean | `true` | Display inline images when supported. |
| `terminal.imageWidthCells` | number | `60` | Preferred inline image width in terminal cells. |
| `terminal.clearOnShrink` | boolean | `false` | Clear empty rows when rendered content shrinks. |
| `terminal.showTerminalProgress` | boolean | `false` | Show OSC 9;4 progress in the terminal tab. |
| `terminal.hyperlinks` | `boolean \| "auto"` | `"auto"` | Override OSC 8 hyperlink detection. |
| `terminal.images` | `"kitty" \| "iterm2" \| "auto" \| false` | `"auto"` | Override inline-image protocol detection. |
| `terminal.trueColor` | `boolean \| "auto"` | `"auto"` | Override true-color detection. |
| `images.autoResize` | boolean | `true` | Resize images to at most 2000 by 2000 pixels before sending them to a model. |
| `images.blockImages` | boolean | `false` | Prevent images from being sent to models. |
| `markdown.codeBlockIndent` | string | `"  "` | Prefix used to indent rendered code blocks. |
| `markdown.mermaid` | `"off" \| "final" \| "streaming"` | `"streaming"` | Mermaid rendering mode. |

See [Terminal Setup](terminal-setup.md) for platform details.

## Network and retries

| Setting | Type | Default | Description |
|---|---|---|---|
| `transport` | `"auto" \| "sse" \| "websocket" \| "websocket-cached"` | `"auto"` | Preferred transport for AI providers that support multiple transports. |
| `httpProxy` | string | None | Proxy URL applied as `HTTP_PROXY` and `HTTPS_PROXY` for nanopi-managed HTTP clients. **Can only be set in agent-directory settings.** |
| `httpIdleTimeoutMs` | number | `300000` | HTTP header and body idle timeout in milliseconds. Set to `0` to disable. |
| `websocketConnectTimeoutMs` | number | `15000` | WebSocket connection timeout in milliseconds. Set to `0` to disable. |
| `retry.enabled` | boolean | `true` | Enable automatic agent-level retry for transient failures. |
| `retry.maxRetries` | number | `3` | Maximum agent-level retry attempts. |
| `retry.baseDelayMs` | number | `15000` | Initial exponential-backoff delay in milliseconds. |
| `retry.maxAgentDelayMs` | number | `60000` | Maximum agent-level retry delay in milliseconds. |
| `retry.nonRetryableErrorPatterns` | string[] | None | Extra case-insensitive `errorMessage` substrings that skip auto-retry, in addition to the built-in quota/billing patterns. |
| `retry.provider.timeoutMs` | number | `httpIdleTimeoutMs` | Provider request timeout in milliseconds. |
| `retry.provider.maxRetries` | number | `0` | Provider-level retry attempts. |
| `retry.provider.maxRetryDelayMs` | number | `60000` | Maximum server-requested delay in milliseconds. Set to `0` to disable the limit. |

Keep `retry.provider.maxRetries` at `0` unless provider-level retries are required. Provider retries can delay nanopi from handling quota and usage-limit errors itself.

`retry.nonRetryableErrorPatterns` is for gateways that return a terminal quota or limit error which still looks retryable, for example a plain HTTP 429 whose body the built-in patterns do not cover. Each entry is a case-insensitive substring of the provider error message.

## Shell

| Setting | Type | Default | Description |
|---|---|---|---|
| `shellPath` | string | Platform default | Custom shell executable path. Supports a leading `~`. |
| `shellCommandPrefix` | string | None | Prefix prepended to every shell command. |
| `npmCommand` | `string[]` | `npm` | Command and arguments used for npm package lookup and installation. |

See [Shell aliases](shell-aliases.md) for shell setup.

## Resources

Resource paths in user settings resolve from the agent directory. Paths in project settings resolve from the project `.nanopi` directory. Absolute paths and `~` are supported.

| Setting | Type | Default | Description |
|---|---|---|---|
| `skills` | `string[]` | `[]` | Skill files or directories. |
| `prompts` | `string[]` | `[]` | Prompt-template files or directories. |
| `enableSkillCommands` | boolean | `true` | Register skills as `/skill:name` commands. |

Resource arrays support glob exclusions with `!pattern`, exact inclusion with `+path`, and exact exclusion with `-path`. nanopi loads resources listed in both user-level and project settings.

## Updates, attribution, and warnings

| Setting | Type | Default | Description |
|---|---|---|---|
| `collapseChangelog` | boolean | `false` | Show only the new version number after an update instead of the changelog entries. |
| `enableProviderAttribution` | boolean | `true` | Send provider attribution headers (`HTTP-Referer` and similar) with requests to OpenRouter and other gateways. `NANOPI_PROVIDER_ATTRIBUTION` overrides it. |
| `warnings.anthropicExtraUsage` | boolean | `true` | Warn when Anthropic subscription authentication may use paid extra usage. |
