# NanopI VS Code extension

Opens the nanopi webui in a VS Code webview panel. The webui is the existing
`nanopi webui` daemon: this package is a thin shell that starts it, reads the
launch URL it prints, and shows that page in an iframe.

## Usage

Run `NanoPi: Open Web UI` from the command palette. The panel starts
`nanopi webui -p 0` in the active workspace folder, so the OS assigns the port
and several windows can each run their own server. Closing the panel stops the
child process.

`nanopi.executable` overrides the command (default `nanopi`); point it at a
built `packages/coding-agent` bundle or a wrapper script when `nanopi` is not
on `PATH`.

## Layout

- `src/supervisor.ts` — spawns `nanopi webui -p 0`, reads the
  `Open: http://127.0.0.1:<port>/?token=<hex>` line, kills the process group on
  stop. Pure Node, no `vscode` import, so it is testable outside the editor.
- `src/panel-html.ts` — the webview document and its CSP.
- `src/extension.ts` — command registration, one webview panel per workspace
  folder.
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
