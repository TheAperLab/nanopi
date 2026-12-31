<a id="cli-and-modes-reference"></a>

# Command Line

This page documents nanopi's built-in command-line commands and options. Run `nanopi --help` or append `--help` to a command for the exact interface in your installed version. The top-level help also includes options registered by compiled-in modules.

```sh
nanopi [options] [--] [@files...] [messages...]
nanopi list
nanopi auth <login|check|print-api-key|print-bearer-token> [options]
nanopi mcp <add|remove|list> [options]
nanopi cloud --provider github-copilot [--repo owner/name | --no-repo | --resume task-id]
nanopi cloud --provider openai [--env environment-id | --resume session-id]
nanopi cloud --provider devin [--org org-id | --resume session-id]
nanopi cloud --provider remote-host --host user@host [--cwd directory] [--password] [--resume session-id]
```

<a id="modes"></a>

## Invocation and output

```sh
nanopi
nanopi --print "Summarize this repository"
git diff | nanopi --print "Review this change"
nanopi --output json "Inspect this repository" > events.jsonl
```

With terminal stdin and stdout, nanopi opens the terminal UI unless `--print`, `--output json`, or `--output rpc` selects another interface. When either stream is redirected and neither JSON nor RPC mode is selected, nanopi uses print mode. See [CLI Integration](cli-integration.md) for choosing between interactive, print, JSON, RPC, and SDK integration.

| Input | Behavior |
|---|---|
| `message` | Provide an initial prompt |
| `@path` | Include a text file or image in the first prompt |
| Piped stdin | Prepend its contents to the first prompt |
| `--` | Stop option parsing so a prompt can begin with `-` |

nanopi resolves `@path` from the current working directory. The working directory also controls project configuration, resource discovery, and session grouping.

`--print` controls whether nanopi runs once and exits. `--output` selects the output interface. `--output text` does not force one-shot execution when stdin and stdout are terminals; use `--print` for that behavior.

| Option | Behavior |
|---|---|
| `-p`, `--print` | Run the supplied prompts, write the final assistant text to stdout, then exit |
| `--output text` | Select text output; still open the terminal UI when stdin and stdout are terminals |
| `--output json` | Run the supplied prompts, write JSONL events to stdout, then exit |
| `--output rpc` | Read JSONL commands from stdin and write responses and events to stdout until shutdown |
| `--export <input> [output]` | Export a session file and exit. The format comes from `output`'s extension (`md`, `html`, `jsonl`) and defaults to HTML; when `output` is omitted Markdown and HTML reuse the input's basename, and a `.jsonl` export fails asking for a destination rather than overwriting `<input>` |
| `--export-format <format>` | Force the export format (`md`, `html`, `jsonl`) regardless of the output path |

nanopi writes no PDF. Export HTML and print that document from a browser when you need one (see [Export or share a session](sessions.md#export-or-share-a-session), which also lists what each build flavor carries).

RPC mode rejects `@file` arguments. JSON and RPC modes reserve stdout for protocol records. See [JSON Event Stream](json.md) and [RPC Protocol](rpc.md).

## GitHub Copilot cloud chat

`nanopi cloud --provider github-copilot` opens an experimental terminal chat with a GitHub-hosted Copilot sandbox. GitHub hosts the model, files, and conversation. GitHub Copilot sign-in is part of this command. For existing local sessions or settings that select a GitHub Copilot model, select another provider's model.

Cloud chat is a `full`-flavor feature: the `base` and `minimal` bundles drop the `cloud` build component and this command answers "the cloud chat is not included in this build". Editor inline completion (`POST /completions` in the webui server, `src/inline-completion/`) is the same: its `inline-completion` component is off in those flavors.

```sh
nanopi cloud --provider github-copilot
nanopi cloud --provider github-copilot --repo owner/name
nanopi cloud --provider github-copilot --no-repo
nanopi cloud --provider github-copilot --resume <task-id>
```

GitHub Copilot checks out the GitHub repository from the current Git checkout. It uses the current branch's configured remote when available, then `origin`, or the only remote if there is one. Use `--repo` to select a different GitHub repository or `--no-repo` for a blank sandbox. A directory without a detectable GitHub remote opens a blank sandbox. GitHub must allow cloud sandbox provisioning for the selected repository and login.

The title shows the GitHub task link and the command to reopen it. The composer appears when the chat is ready. Type `/` to see the cloud commands. `/exit` disconnects and leaves the cloud session available to resume.

Use `/resume` to search recent GitHub cloud sessions from the terminal. `/resume <task-id>` also accepts a GitHub Copilot task link. The current session stays open until the selected session connects.

`!command` runs a shell command in the GitHub sandbox when the host advertises shell support. The composer uses a red `>` for shell input, a yellow `>` in Plan mode, and a blue `>` for normal chat. The chat displays the command's output preview and exit code when GitHub reports them.

Copilot tool calls appear in the transcript as they run. Use the configured tool-output shortcut, Ctrl+O by default, to expand the output. The transcript displays the arguments and output GitHub reports.

`/model` opens the GitHub Copilot model picker. Use `/model <model-id>` to choose an available model, or `/model default` to use Auto. If GitHub rejects a model as unavailable, the next message uses Auto. The rejected turn shows the error returned by GitHub.

`/plan` toggles GitHub's Plan mode. `/permissions` shows the current tool approval mode and which settings GitHub allows. Use `/permissions <mode>` to change it and `/approve` or `/deny` to answer a pending confirmation. `/yolo` toggles GitHub's `allow-all` approval mode when available. The terminal waits for the GitHub host to confirm changes.

`/session` shows the GitHub task, session name, and resume command. `/name <title>` changes the session name through the host. `/status` shows the selected model, approval mode, per-turn token statistics (input, output, cache read, and the reporting model), and credit usage. `/copy` copies the last assistant reply and `/hotkeys` lists the configured cloud shortcuts. `/retry` resumes the last failed turn when GitHub says it can resume, or sends its prompt with the selected model after a model-unavailable error.

`/usage` shows the Copilot account's credits used this billing cycle and the recorded credits for the current cloud session. GitHub can report the session's usage after the turn finishes.

`/context` shows context-window occupancy, not token statistics. When the cloud host reports its context breakdown (`currentTokens`, `tokenLimit`, `systemTokens`, `conversationTokens`, `toolDefinitionsTokens`), the dialog shows those parts and the host's limit. Otherwise the host only supplies per-turn token counts, so the dialog shows the latest turn's prompt footprint (uncached input plus cache read) against the model's advertised window from the catalog. Output belongs to the current turn and is never counted as window occupancy; per-turn input, output, and cache-read counts live in `/status`. The system prompt, instructions, skills, and tool definitions stay unattributed when the host does not report them.

`/init` and `/review` are the cloud agent's own commands. nanopi sends them to the cloud chat unchanged, so the sandbox's AGENTS.md generation and review behavior follows the hosted agent; both are offered in completion.

Credentials are tried in this order:

1. The saved GitHub.com login from `gh auth token`
2. An existing GitHub.com device credential saved by an earlier nanopi version
3. `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, then a GitHub entry in `.netrc` (`_netrc` on Windows, or the file selected by `NETRC`)
4. Interactive device sign-in. Open the printed GitHub link and enter the displayed code. The device token stays in memory for this invocation.

## SSH workspace

Run `nanopi cloud --provider remote-host --host user@host --cwd project` to work in the remote login directory's `project` subdirectory. The `local` provider name opens the same SSH workspace. OpenSSH handles authentication. Use `--password` to skip public keys. Tools run on the remote host while model access, approvals and session history stay local. Use `--resume` with a session ID from the same workspace.

## OpenAI cloud chat

Run `nanopi cloud --provider openai` directly. If sign-in is needed, open the printed link in a browser that can reach the local callback port. The session continues after authorization. You can also sign in separately with `auth login`.

```sh
nanopi auth login --provider openai --cloud
nanopi cloud --provider openai
nanopi cloud --provider openai --env <environment-id>
nanopi cloud --provider openai --resume <session-id>
```

The Cloud sign-in uses the same nanopi credential as `auth login --provider openai-codex`. The regular `auth login --provider openai` authorizes Responses API requests. Add `--no-browser` to print the login link or device code when signing in on a remote machine.

The command checks the ChatGPT plan and requires Plus or higher. OpenAI controls Cloud availability for the signed-in account and hosts the workspace and conversation. Use `--env` to choose a saved environment or `--resume` to reopen an existing session. `/session` shows the session ID and resume command. `/exit` disconnects and leaves remote work running. Finish pending tool approvals from the same session at chatgpt.com/codex when prompted.

Answer `n` at the device sign-in prompt to proceed to the last group.

GitHub requires an eligible Copilot account and a supported OAuth App or GitHub App user token for provisioning. The client keeps newly acquired credentials in memory and uses a GitHub-issued sealed token for the agent handshake. GitHub can change the sandbox endpoints used by this experimental command.

## Devin cloud chat

NanoPi connects directly to the [Devin ACP WebSocket API](https://docs.devin.ai/api-reference/acp) using your personal OAuth account. Without a saved sign-in, the command prints a browser link and waits for the local callback. You can also sign in separately with `nanopi auth login --provider devin --cloud`. Devin must accept the sign-in during the ACP handshake before NanoPi can open a session.

```sh
nanopi auth login --provider devin --cloud
nanopi cloud --provider devin
nanopi cloud --provider devin --org <org-id>
nanopi cloud --provider devin --resume <session-id>
```

Devin determines whether the signed-in account can create or resume a Cloud session. Use `--org` to target an organization or `--resume` to reopen an existing session. The two options are mutually exclusive. Type `/` in the composer to see the 18 commands.

Use `/model`, `/org`, `/repo`, and `/platform` to select options offered by Devin. Set the organization, repository, and platform before sending the first prompt. Use `/resume` to search recent sessions, or pass a session ID or a Devin session link. The current session stays open until the selected session connects.

`/session` shows the session ID, account plan, and resume command. `/status` shows selected settings and activity. `/name <title>` renames the session, `/open` opens it in a browser, and `/exit` disconnects. `/usage` shows the Devin quota and any reported session cost. `/context` shows the usage Devin reports for the current context window.

`/cancel` stops the active turn. `/retry` resends the latest prompt when Devin reports its turn failed. `/copy` copies the latest assistant reply and `/hotkeys` lists the configured cloud shortcuts. `/init` and `/review` are sent to the cloud agent as entered.

<a id="model-options"></a>

## Models

```sh
nanopi --model sonnet:high
```

See [Choose a Model](models.md) for model selection and [Providers](providers.md) for credentials.

- `--provider <name>`<br>
  Restricts `--model` lookup to one provider. It requires `--model`.
- `--model <pattern>`<br>
  Selects by exact ID or fuzzy ID/name match. It accepts `provider/id` and an optional `:<thinking>` suffix.
- `--api-key <key>`<br>
  Uses a non-persistent API-key override. It requires a model selected through `--model` or `--models`.
- `--thinking <level>`<br>
  Sets `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. It overrides a `--model` suffix and is clamped to the model's capabilities.
- `--models <patterns>`<br>
  Sets a comma-separated scope for startup and cycling. It accepts exact IDs, fuzzy matches, case-insensitive globs, and optional `:<thinking>` suffixes.
- `--list-models [search]`<br>
  Lists available models, optionally filtered by a fuzzy search, then exits.

<a id="session-options"></a>

## Sessions

```sh
nanopi --continue
```

See [Sessions and Context](sessions.md) for resuming, forking, naming, and storing sessions.

- `-c`, `--continue`<br>
  Continues the most recent session for the current project.
- `-r`, `--resume`<br>
  Opens the session selector.
- `--session <path|id>`<br>
  Opens by file path, exact ID, or partial ID. nanopi searches the current project first and offers to fork a cross-project match.
- `--session-id <id>`<br>
  Opens the exact project session ID or creates it if absent. IDs accept letters, numbers, `.`, `_`, and `-`.
- `--fork <path|id>`<br>
  Forks an existing session into a new session for the current project.
- `--session-dir <dir>`<br>
  Overrides storage and lookup. It takes precedence over `NANOPI_CODING_AGENT_SESSION_DIR` and the `sessionDir` setting.
- `--no-session`<br>
  Uses an in-memory session that is not persisted.
- `-n`, `--name <name>`<br>
  Sets the session display name.

Constraints:

- Session IDs must start and end with a letter or number.
- `--fork` cannot be combined with `--session`, `--continue`, `--resume`, or `--no-session`.
- `--session-id` cannot be combined with `--session`, `--continue`, or `--resume`. Combine it with `--fork` to choose the new ID.

<a id="tool-options"></a>

## Tools

```sh
nanopi --tools read,grep,find,ls --print "Review this project"
```

See [Settings](settings.md#tools) for configuring the default tool selection.

- `-t`, `--tools <list>`<br>
  Replaces the default selection with a comma-separated allowlist of built-in, module, or custom tools. Entries are tool names or patterns where `*` matches any characters. A list of only `+name` and `-name` entries is not an allowlist; it changes the default selection instead.
- `-xt`, `--exclude-tools <list>`<br>
  Disables comma-separated tool names or patterns after all other selection options.
- `-nbt`, `--no-builtin-tools`<br>
  Disables default built-in tools while retaining module and custom tools.
- `-nt`, `--no-tools`<br>
  Starts with all built-in, module, and custom tools disabled.

Default enabled tools are `read`, `bash`, `edit`, and `write`, unless `defaultTools` changes them. `--tools` with plain names replaces the whole selection, so name every tool you want. Like `defaultTools`, it also accepts a list of only `+name` and `-name` entries, which adds tools to or removes them from the default selection: `nanopi --tools +grep,-write` keeps the other default tools, enables `grep`, and disables `write`. These entries take exact tool names, not `*` patterns; use `--exclude-tools` to disable tools by pattern. Plain names and `+name`/`-name` entries cannot be mixed. A runtime reload enables tools newly added to `defaultTools`, but a tool removed with `-name` stays removed.

| Built-in | Purpose |
|---|---|
| `read` | Read text files and supported images |
| `bash` | Run shell commands |
| `powershell` | Run PowerShell commands on Windows |
| `edit` | Apply exact text replacements to an existing file |
| `write` | Create or overwrite a file |
| `grep` | Search file contents |
| `find` | Find paths using glob patterns |
| `ls` | List directory contents |

<a id="resource-options"></a>

## Resources

```sh
nanopi --skill ./skills/pdf-tools
```

See [Configuration](configuration.md) for conventional directories and project trust and [Settings](settings.md#resources) for configured paths.

Modules are compiled in and are not resources: `--modules` narrows the built-in set, and it cannot load a file. See [Prompts and process](#prompts-and-process) for `--modules`, and [Modules](modules.md) for adding one in code.

- `--skill <path>`<br>
  Loads a skill file or directory and is repeatable.
- `-ns`, `--no-skills`<br>
  Disables discovered and configured skills. Explicit `--skill` paths still load.
- `--prompt-template <path>`<br>
  Loads a prompt-template file or directory and is repeatable.
- `-np`, `--no-prompt-templates`<br>
  Disables discovered and configured templates. Explicit `--prompt-template` paths still load.
- `-nc`, `--no-context-files`<br>
  Disables `AGENTS.md` and `CLAUDE.md` discovery.

Resource paths apply only to the current process. Relative paths resolve from the current working directory.

<a id="prompt-and-display-options"></a>

## Prompts and process

```sh
nanopi --append-system-prompt ./instructions.md
```

See [Configuration](configuration.md) for saved configuration, [Security](security.md#understand-project-trust) for project trust, and [Environment Variables](environment-variables.md) for process controls.

- `--system-prompt <text|path>`<br>
  Replaces the default system prompt with text or the contents of an existing file.
- `--append-system-prompt <text|path>`<br>
  Appends text or an existing file to the system prompt and is repeatable.
- `--preset <path|name>`<br>
  Appends a preset prompt file. A bare name resolves to `presets/<name>.md` in the project, then in the agent directory; without the flag, `.nanopi/PRESET_PROMPTS.md` or `<agent-dir>/PRESET_PROMPTS.md` applies. See [Preset prompts](configuration.md#preset-prompts).
- `--verbose`<br>
  Shows verbose interactive startup information, overriding `quietStartup`.
- `-a`, `--approve`<br>
  Trusts project-local configuration and resources for this process.
- `-na`, `--no-approve`<br>
  Ignores trust-gated project-local configuration and resources for this process.
- `--offline`<br>
  Disables automatic network activity, including model catalog refreshes. Equivalent to `NANOPI_OFFLINE=1`.
- `-h`, `--help`<br>
  Shows help, including flags registered by compiled-in modules, then exits.
- `-v`, `--version`<br>
  Shows the nanopi version, then exits.
- `--modules <names>`<br>
  Enables only the listed built-in modules for this run, replacing the build's default set. It cannot add a module the build does not carry; see [Modules](modules.md).

Modules may register additional long-form options. Unknown short options are rejected.

## Package commands

The `install`, `remove`, and `list` package commands are gone: modules are compiled in, so there is nothing to install. Skills and prompt templates are files, discovered from the agent directory and the project; see [Skills](skills.md) and [Prompt Templates](prompt-templates.md).

### Aliases and command options

- `-a`, `--approve` trusts project-local files for one command. `-na`, `--no-approve` ignores trust-gated project-local files.
- Append `-h` or `--help` to a command for its exact usage and option constraints.

## Credential commands

```sh
nanopi auth check --provider openai --json
nanopi auth login --provider openai-codex
```

Authentication commands require `--provider <provider>` or `--model <model>`. See [Providers](providers.md) for supported methods.

| Command | Description |
|---|---|
| `nanopi auth login` | Run a provider's OAuth sign-in without starting a session, then exit |
| `nanopi auth check` | Print `ready`, `not_ready`, or `invalid`; exit with status `0`, `1`, or `2`, respectively |
| `nanopi auth print-api-key` | Print the resolved API key |
| `nanopi auth print-bearer-token` | Print a resolved OAuth bearer token |

| Option | Applies to | Description |
|---|---|---|
| `--provider <provider>` | All | Resolve credentials for a provider |
| `--model <model>` | All | Resolve credentials from a model; may be combined with `--provider` |
| `--json` | `auth check` | Write the structured result as JSON |
| `--credentials` | `auth check` | Emit the resolved credential when ready |
| `--no-refresh` | `auth check` | Do not refresh expired OAuth credentials; refresh is the default |
| `--min-expiry <duration>` | `print-bearer-token` | Require remaining token lifetime using `ms`, `s`, `m`, or `h`, such as `30m` |
| `--no-browser` | `auth login` | Print the sign-in URL or device code instead of opening a browser |
| `--cloud` | `auth login --provider openai` | Authorize Codex Cloud for nanopi |

`auth login` answers the flow's questions on the terminal: an OAuth flow that opens a URL, asks which sign-in method to use, or waits for a pasted code works the same way it does under `/login`. A build whose credentials are not managed by nanopi (no OAuth flows compiled in) has nothing to log in to, so use an API key instead.

Credential-printing commands write secrets to stdout.

## MCP commands

```sh
nanopi mcp list
nanopi mcp add fs -- npx -y @modelcontextprotocol/server-filesystem .
nanopi mcp add remote --url https://mcp.example.com/mcp --header "authorization=Bearer $TOKEN"
nanopi mcp remove fs
```

`nanopi mcp add` writes one server and exits: no session, no model, no connection attempt. Everything after `--` is the server command's own argv, so flags belonging to the server are never parsed as nanopi's.

| Command | Description |
|---|---|
| `nanopi mcp list` | List every server this project can reach, with the file each came from |
| `nanopi mcp add <name>` | Write one server; `--command` for stdio or `--url` for http |
| `nanopi mcp remove <name>` | Remove a server from nanopi's own config files |

| Option | Applies to | Description |
|---|---|---|
| `--command <command>` | `add` | stdio server executable; its arguments follow, after `--` |
| `--url <url>` | `add` | http server endpoint |
| `--env KEY=VALUE` | `add` | Environment for a stdio server (repeatable) |
| `--header NAME=VALUE` | `add` | Request header for an http server (repeatable) |
| `--cwd <dir>` | `add` | Working directory for a stdio server |
| `--project` | `add`, `remove` | Use the checkout's `.nanopi/mcp.json` instead of the user's `~/.nanopi/mcp.json` |
| `--global` | `remove` | Restrict the removal to the user's file |
| `--force` | `add` | Replace an existing server of the same name |

Servers written by these commands are read like any other: `/mcp` lists them with their source, and servers configured for another client (Cursor, Claude Desktop, …) are still discovered. Those discovered files are read-only for nanopi, so `mcp remove` says which file a name it cannot delete came from.
