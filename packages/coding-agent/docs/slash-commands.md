# Slash commands

Type `/` in nanopi's terminal editor to search the commands available in the current session. This page lists the built-in commands in the current nanopi release.

Extensions, prompt templates, and skills can add commands. The command menu in nanopi is therefore the exact reference for the resources loaded in your session.

## Models and settings

| Command | Description |
|---|---|
| `/settings` | Open settings |
| `/model [provider/model]` | Select a model |
| `/effort [level]` | Set the thinking effort |
| `/scoped-models` | Configure the models used by interactive cycling |
| `/login [provider]` | Add provider authentication |
| `/logout` | Remove provider authentication |

## Sessions and context

| Command | Description |
|---|---|
| `/new` | Start a new session |
| `/newtree` | Start a new session in a new git worktree (detached at HEAD) |
| `/resume` | Switch to another saved session |
| `/name [name]` | Set the session display name, or show the current name when omitted |
| `/session` | Show current session information and statistics |
| `/usage` | Open a scrollable window with subscription quota and reset times |
| `/tree` | Navigate the session tree |
| `/fork` | Create a new session from an earlier user message |
| `/clone` | Duplicate the current session at its current position |
| `/compact [instructions]` | Compact the current context, optionally with custom instructions |
| `/import <path>` | Import and resume a JSONL session |
| `/context` | Show the current context-window distribution with previews |
| `/review [instructions]` | Read-only reviewer for defects and risks in a diff (no edits); bare command opens a target picker |

The `/usage` window shows separate rows for Sign in with ChatGPT and OpenAI Codex. Codex quota requires a Codex login. For Sign in with ChatGPT, check [ChatGPT Settings → Usage](https://chatgpt.com/settings/usage).

## Export and share

| Command | Description |
|---|---|
| `/copy` | Copy the last assistant message |
| `/export [path]` | Export the session; the path extension picks `.md`, `.html` (default), or `.jsonl` |
| `/share` | Upload the session and return a viewer link |

Review a session before exporting or sharing it. Sessions can contain prompts, tool arguments, command output, file contents, and credentials exposed during the conversation.

## Runtime and project

| Command | Description |
|---|---|
| `/trust` | Save a project trust decision for future nanopi processes |
| `/hotkeys` | Show active keyboard shortcuts |
| `/init [instructions]` | Generate an AGENTS.md contributor guide for the repository |
| `/btw <question>` | Ask a side question about this session. The conversation tail goes to the model with no tools, and the answer is shown as a `btw` row that is never projected into the next request, so it stays out of the context |
| `/remember [entry]` | Distill this session into AGENTS.md entries, or write the given entry; every entry is validated, deduped against the file, and confirmed before it is written. `--list` shows what the file holds with each entry's age; `--prune` offers the entries whose paths no longer exist or that nobody has confirmed for six months |
| `/forget [numbers]` | Delete memory entries by the numbers `/remember --list` prints |
| `/exit` | Quit nanopi |

## Commands added by resources

- Extensions can register commands with their own arguments and completion behavior.
- Each prompt template is available under its template name.
- Skills are available as `/skill:name` when skill commands are enabled.

Restart nanopi after adding or changing a discovered command resource. See [Prompt Templates](prompt-templates.md) and [Skills](skills.md) for their loading and naming rules; module commands are static code registrations.
