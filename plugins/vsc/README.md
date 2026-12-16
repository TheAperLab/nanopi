# NanopI VS Code extension

Opens the nanopi webui in a VS Code webview panel and adds editor inline
completion. The webui is the existing `nanopi webui` daemon: this package is a
thin shell that starts it, reads the launch URL it prints, shows that page in an
iframe, and asks the same server for completions.

## Usage

Run `NanoPi: Open Web UI` from the command palette. The panel starts
`nanopi webui -p 0` in the active workspace folder, so the OS assigns the port
and several windows can each run their own server. Closing the panel releases
the panel's claim on that folder's child, so the child stops then unless the
inline completion provider has claimed it; the completion provider keeps its
claim until the extension deactivates or the folder is removed.

`nanopi.executable` overrides the command (default `nanopi`); point it at a
built `packages/coding-agent` bundle or a wrapper script when `nanopi` is not
on `PATH`.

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

The editor's state is pulled by the CLI, not pushed: the shell starts a loopback
listener before it spawns the `nanopi webui` child, puts its URL in that child's
`NANOPI_IDE_ENDPOINT` (`http://127.0.0.1:<port>/?token=<uuid>`), and answers
`GET /ide/context` with the files the editor has open, active file first
(`src/ide-channel.ts`). A session reads it once per run, in
`before_agent_start`, and renders it as its own `<ide_context>` prompt section
(`packages/extra/src/ide-context.ts`).

Nothing is cached and nothing is written to disk: the snapshot is computed per
request from `tabGroups`, the token is created for that child and never outlives
it, and a session the editor did not start (a `nanopi` typed by hand, print
mode) has no endpoint and therefore no editor state. The listener closes when
the child stops. Live cursor and selection state is not in this version.

The endpoint is a capability, so it stays with the child the shell started: the
CLI drops `NANOPI_IDE_ENDPOINT` (and the session metadata next to it) from the
environment of the processes it spawns for the model — shell commands, `bash_bg`
jobs, the `grep`/`find` ripgrep and fd children, subagents and other CLI
children, the subagent worktree's `pnpm run check`, config `!command` values,
MCP servers, LSP servers, the webui terminal. A subagent therefore has no
editor state either, and the model's own commands never carry the token.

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

## Layout

- `src/supervisor.ts` — spawns `nanopi webui -p 0`, reads the
  `Open: http://127.0.0.1:<port>/?token=<hex>` line, kills the process group on
  stop. Pure Node, no `vscode` import, so it is testable outside the editor.
- `src/panel-html.ts` — the webview document, its CSP and its diff bridge.
- `src/completion.ts` — prefix/suffix trimming and the `POST /completions` call.
- `src/ide-channel.ts` — the loopback listener a CLI child reads its editor state
  from, and the endpoint it is given in `NANOPI_IDE_ENDPOINT`.
- `src/ide-context.ts` — the open-file snapshot the channel serves.
- `src/change-diff.ts` — the pending change's two sides, the daemon request for
  them, and the virtual-document keys the diff view reads.
- `src/workspace-servers.ts` — one-child-per-folder registry shared by the
  panel and completion.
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

See [Visual Studio shell](../vs/README.md) for what a second shell would need
and `.agents/notes/implemented/feature/2026-12-15-vscode-webui-shell.md` for the
reasoning behind keeping the two shells separate.
