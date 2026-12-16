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

The shell reports the files the editor has open, active file first, so the model
sees what the user is working in. Tab and active-editor changes post
`{ files, active }` to `POST /ide/context` on the folder's daemon, debounced, and
only when that daemon is already running: a window whose user never opened the
panel or completed has no child, and reporting context does not start one. The
daemon keeps the last snapshot and renders it into the next turn's prompt as an
`<ide_context>` section (`packages/extra/src/ide-context.ts`), so closing the
last editor posts `{ files: [] }` to clear it. Live cursor and
selection state pushed to a CLI session is a separate transport and is not in
this version.

## Approval of file changes

In the webui panel the permission card for an `edit`/`write` call shows the
unified patch the call would make, which the daemon computes without writing
(`previewFileChange`). The file stays untouched until the user clicks approve:
the model's change is reviewed as a diff, not as a replacement argument.

## Layout

- `src/supervisor.ts` — spawns `nanopi webui -p 0`, reads the
  `Open: http://127.0.0.1:<port>/?token=<hex>` line, kills the process group on
  stop. Pure Node, no `vscode` import, so it is testable outside the editor.
- `src/panel-html.ts` — the webview document and its CSP.
- `src/completion.ts` — prefix/suffix trimming and the `POST /completions` call.
- `src/ide-context.ts` — the open-file snapshot and the `POST /ide/context` call.
- `src/workspace-servers.ts` — one-child-per-folder registry shared by the
  panel and completion.
- `src/extension.ts` — command and inline-completion registration, one webview
  panel per workspace folder.
- `scripts/build.mjs` — esbuild bundle to `dist/extension.cjs`.

## Develop

```bash
pnpm install
pnpm --filter @nanopi/vscode-extension run build
pnpm --filter @nanopi/vscode-extension run typecheck
pnpm --filter @nanopi/vscode-extension test
```

The extension host inside VS Code is older than the `node >= 24` floor the
coding agent needs, so the extension never imports the SDK; it only spawns the
CLI. That is also why the bundle is emitted as `.cjs`: the package is ESM
(`"type": "module"`), and the extension host loads `main` with `require`.

## Not shipped yet

Packing a `.vsix` (publisher account, Marketplace / Open VSX listing) is left
out on purpose; see [Visual Studio shell](../vs/README.md) for what a second
shell would need and `.agents/notes/implemented/feature/2026-12-15-vscode-webui-shell.md`
for the reasoning.
