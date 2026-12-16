# NanopI VS Code extension

Opens the nanopi webui in a VS Code webview panel or the Activity Bar side bar,
and adds editor inline completion, editor diffs for pending file changes, and
editor context for the CLI. The webui is the existing `nanopi webui` daemon:
this package is a thin shell that starts it, reads the launch URL it prints,
shows that page in an iframe, and asks the same server for completions.

## Usage

- `NanoPi: Open Web UI` (or `ctrl+shift+l` / `cmd+shift+l` when no editor has
  the text focus, so the default `editor.action.selectHighlights` keeps working)
  opens the webui in an editor tab.
- `NanoPi: Open Web UI in Side Bar` reveals the Activity Bar view, which serves
  the same webui in the same window.
- `NanoPi: Show Logs` opens the extension's output channel.

The panel and the side bar view are both restorable: a window reload brings a
webview back through `registerWebviewPanelSerializer`, and the side bar view is
resolved again by VS Code. Either starts `nanopi webui -p 0` in the active
workspace folder, so the OS assigns the port and several windows can each run
their own server. Closing a webview releases its claim on that folder's child, so
the child stops then unless the other webview or the inline completion provider
still claims it; the completion provider keeps its claim until the extension
deactivates or the folder is removed.

`nanopi.executable` overrides the command (default `nanopi`); point it at a
built `packages/coding-agent` bundle or a wrapper script when `nanopi` is not
on `PATH`.

## Remote windows

In a remote window (SSH, Dev Container, WSL, tunnels) the webview renders on the
client machine while the child listens on the remote loopback, so the raw
`http://127.0.0.1:<port>` launch URL would point the iframe at the client's own
port. The extension resolves it through `vscode.env.asExternalUri` before the
iframe loads it. The launch URL carries the daemon's bearer token, so the
forwarded URL is checked first: a relay origin (a non-loopback host), an IPv6
literal the webview CSP cannot name, or a URL that lost the token is refused and
the panel falls back to the loopback address with an error message
(`src/remote-url.ts`).

## Inline completion

The extension registers an `InlineCompletionItemProvider` for every document
and posts `{ prefix, suffix }` to `POST /completions` on the workspace's webui
server. The server owns the model and the credentials:

- `completion.model` (settings.json) defaults to `auto`: the first OAuth sign-in
  that can answer. GitHub Copilot is tried first, with the GitHub sign-in
  `nanopi cloud --provider github-copilot` already reads (`gh auth token`, a
  stored credential, `COPILOT_GITHUB_TOKEN` / `GH_TOKEN` / `GITHUB_TOKEN`, or
  `.netrc`) against GitHub's fill-in-the-middle engine. Then every OAuth
  sign-in that has a completion endpoint of its own, the session's own provider
  first:

  - `deepseek` (account sign-in): its FIM Completion API,
    `POST https://api.deepseek.com/beta/completions` with `prompt` + `suffix`,
    authenticated by the account's `x-dsh-auth-token`.
  - `kiro`: the CodeWhisperer completions route the sign-in's own
    `codewhisperer:completions` scope is issued for,
    `POST {model-host}/generatecompletions` with the file's prefix/suffix as
    `fileContext.leftFileContent` / `rightFileContent`. The extension sends the
    file's workspace-relative name and VS Code language id for this one; the
    other providers ignore both.
  - Anthropic, Kimi Code, xAI, Meta, Antigravity, Devin, ChatGPT, OpenRouter
    have no completion endpoint of their own and are skipped, not asked a chat
    turn per keystroke; with only those signed in, `auto` returns an empty
    suggestion and an error naming them.

  API-key providers are not part of `auto`.
- `completion.model: "github-copilot"` limits it to GitHub Copilot. Set it to a
  `provider/modelId` from the configured catalog for a FIM model, with
  `completion.baseUrl` when that endpoint lives elsewhere (DeepSeek:
  `https://api.deepseek.com/beta`).
- `nanopi.inlineCompletion` (default true) turns the provider off in the
  editor; `completion.model: ""` disables it on the server.

The panel and the completion provider share one `nanopi webui` child per
workspace folder (`src/workspace-servers.ts`). The child starts on the first
completion request or panel open, and stops when the extension deactivates or
the panel and completion both release the folder.

## Editor context

The extension owns one loopback listener per workspace folder
(`src/ide-channel.ts`) and publishes its URL, `NANOPI_IDE_ENDPOINT`
(`http://127.0.0.1:<port>/?token=<uuid>`), in two places:

- the `nanopi webui` child's environment, and
- the folder's integrated terminals, through
  `context.environmentVariableCollection.getScoped({ workspaceFolder })` with
  `applyAtProcessCreation` and `applyAtShellIntegration`. A `nanopi` the user
  types in a terminal is not a child of this shell, so the terminal environment
  is the only way it can know the editor exists. The listener therefore outlives
  a closed panel and dies with the folder or the window; every folder open at
  activation gets one, and the collection is not persistent, because the
  endpoint names a port of this window and must not be cached across a reload.

The listener answers two routes: `GET /ide/context` (one snapshot) and
`GET /ide/context/events` (an SSE stream that pushes a new snapshot whenever the
editor changes — a tab opened or closed, the active editor, the caret or the
selection). The snapshot is the open text files, active file first, plus the
caret and the selected text of the active editor (cut at 2 000 characters).

`packages/extra/src/ide-context.ts` reads it: the first run pulls, and once the
stream has delivered a snapshot the next run reads the latest one without
asking. The snapshot becomes the `<ide_context>` prompt section, with the caret
and the selection next to the file list.

The token is per folder and window, and the CLI never hands it to the model: it
drops `NANOPI_IDE_ENDPOINT` (and the session metadata next to it) from the
environment of the processes it spawns — shell commands, `bash_bg` jobs, the
`grep`/`find` ripgrep and fd children, subagents and other CLI children, the
subagent worktree's `pnpm run check`, config `!command` values, MCP servers, LSP
servers, the webui terminal. A subagent therefore has no editor state either,
and the model's own commands never carry the token.

## Approval of file changes

In the webui panel the permission card for an `edit`/`write` call shows the
unified patch the call would make, which the daemon computes without writing
(`previewFileChange`). The file stays untouched until the user clicks approve:
the model's change is reviewed as a diff, not as a replacement argument.

When the panel is hosted in the editor, the card also offers to open that change
in the editor's own diff view. The button posts one message out of the webui's
iframe; the panel document's bridge forwards it to the extension host
(`OPEN_DIFF_MESSAGE`), which fetches both sides of the still-pending change from
the daemon (`GET /chat/permission/change`) and runs `vscode.diff` on two virtual
documents (`src/change-diff.ts`). The left side is the text on disk, the right
side is what the call would leave behind; nothing is written, and the approval
gate keeps holding the change. Which columns the diff opens in is the editor's
own call: `diffEditor.renderSideBySide` with
`useInlineViewWhenSpaceIsLimited` and its breakpoint (both on by default) pick
two columns when the column is wide enough and the inline view when it is not.
The shell overrides neither setting.

The diff tab answers the card from its title bar: `NanoPi: Accept Change`
(`ctrl+s` / `cmd+s`) and `NanoPi: Reject Change`. Both buttons and the keybinding
are gated by `nanopi.diff.focused`, raised from the active tab: it is true only
while the tab in front is a change diff, so a closed or hidden diff tab never
takes `ctrl+s` away from the editors that save real files.

- **Accept** sends `allow_once` — this call, not the tool for the rest of the
  session. The right-hand side is made writable for the session, so the user can
  correct the change first; when they edited it, the text they left travels with
  the approval as `content` and the daemon substitutes it into the call's
  arguments (`packages/extra/src/accepted-change.ts`): `write` takes it as the
  body, `edit` becomes one replacement of the whole current file. The tool still
  writes the file, so its own write path stays in charge. A text the call cannot
  carry is a refusal, never a silent fallback to the model's version.
- **Reject** sends `deny`, and carries a corrected `content` too: the call stays
  refused, but the text the user fixed is filed under its id rather than thrown
  away.

The same text carries the left side of the diff as `shown`. The accepted text is
applied only if the file on disk still holds that text — the model writing the
same file again in the same turn, or another process editing it, would otherwise
be overwritten with nothing to show for it. When the file has moved, the call is
refused with the reason, not written over.

The accepted text is filed under the call's id, not on the prompt answer: a call
the gate lets through on its own (`allow_session` for the tool already, or a
class the model judged) has no card and no prompt answer, and the text would be
dropped there. `GET /chat/permission/change` answers the call's `call_id` with
the two sides, and `POST /chat/permission/content` takes the corrected text
against it.

Both commands drop the diff's documents afterwards, so the same tab cannot answer
the card a second time; the context key falls at the same time, and the tab's
buttons go with it.

## Layout

- `src/supervisor.ts` — spawns `nanopi webui -p 0`, reads the
  `Open: http://127.0.0.1:<port>/?token=<hex>` line, kills the process group on
  stop. Pure Node, no `vscode` import, so it is testable outside the editor.
- `src/panel-html.ts` — the webview document, its CSP and its diff bridge.
- `src/completion.ts` — prefix/suffix trimming and the `POST /completions` call.
- `src/ide-channel.ts` — the loopback listener a CLI reads its editor state from
  (`GET /ide/context` and the `GET /ide/context/events` push stream), and the
  endpoint it is given in `NANOPI_IDE_ENDPOINT`.
- `src/ide-context.ts` — the open-file, caret and selection snapshot the channel
  serves.
- `src/remote-url.ts` — the `asExternalUri` check that keeps a remote window's
  forwarded URL on loopback and carrying the launch token.
- `src/change-diff.ts` — the pending change's two sides, the daemon requests for
  them and for the answer, and the virtual-document keys the diff view reads.
- `src/workspace-servers.ts` — one-child-per-folder registry shared by the
  panel, the side bar view and completion.
- `src/extension.ts` — command, inline-completion and diff-view registration, one
  webview panel per workspace folder.
- `scripts/build.mjs` — esbuild bundle to `dist/extension.cjs`.

## Develop

```bash
pnpm install
pnpm --filter nanopi-vscode run build
pnpm --filter nanopi-vscode run typecheck
pnpm --filter nanopi-vscode test
```

The extension host inside VS Code is older than the `node >= 24` floor the
coding agent needs, so the extension never imports the SDK; it only spawns the
CLI. That is also why the bundle is emitted as `.cjs`: the package is ESM
(`"type": "module"`), and the extension host loads `main` with `require`.

## Package

Build first, then pack the extension into a `.vsix`:

```bash
pnpm --filter nanopi-vscode run build
pnpm --filter nanopi-vscode run package
```

`.vscodeignore` keeps `src/`, `scripts/`, `test/` and `node_modules/` out of the
archive, so the bundle in `dist/extension.cjs` and `LICENSE` are all the shell
needs. The VSIX still needs `nanopi` on `PATH` at runtime — it ships no agent
code. Packing needs no login; publishing to the Marketplace or Open VSX needs a
`publisher` account and token.

## Settings schema

The manifest's `jsonValidation` entry gives `.nanopi/settings.json` the daemon's
own schema. It is not kept as a second copy in this package: `scripts/build.mjs`
copies `packages/coding-agent/schemas/settings.schema.json` (generated by
`npm run generate:schemas`) into `dist/schema/`, and `.vscodeignore` keeps `dist/`
so the schema travels inside the VSIX.

See [Visual Studio shell](../vs/README.md) for what a second shell would need
and `.agents/notes/implemented/feature/2026-12-15-vscode-webui-shell.md` for the
reasoning behind keeping the two shells separate.
