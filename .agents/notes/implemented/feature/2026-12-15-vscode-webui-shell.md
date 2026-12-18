# Agent Note: VS Code shell for the webui, and why Visual Studio is a separate package

Status: implemented

## Problem

Issue #1105 asked for VS Code and Visual Studio extensions backed by nanopi,
with the UI taken from the webui, and then asked for one shared "vsix". The
shared-package part of that request does not hold:

- A VSIX is a zip, but the manifest decides where it installs. vsce writes
  `<InstallationTarget Id="Microsoft.VisualStudio.Code"/>` plus a Node
  extension-host asset. Visual Studio's VSIXInstaller accepts only
  `Microsoft.VisualStudio.Community/Pro/Enterprise` SKUs and rejects a VS Code
  VSIX with `NoApplicableSKUsException`. The reverse also fails.
- Even if the two sets of assets were jammed into one archive, there is no
  line of shared code between them: a VS Code extension is JS/TS against the
  `vscode` API, a Visual Studio extension is .NET assemblies plus a pkgdef/MEF
  or VisualStudio.Extensibility. Both can call the daemon's webui HTTP API.

So the deliverable is one frontend and two thin shells, not one VSIX.

## Decision

`plugins/vsc` is a TypeScript VS Code extension shell. It never imports the SDK
or the agent; it only:

1. spawns `nanopi webui -p 0` with the workspace folder as cwd
   (`src/supervisor.ts`),
2. parses the `Open: http://127.0.0.1:<port>/?token=<hex>` line from the
   child's output (both streams: the CLI's `takeOverStdout()` rewrites stdout
   writes onto stderr),
3. sets that URL as an iframe in a `WebviewPanel` whose CSP `frame-src` names
   only `http://127.0.0.1:<port>` (`src/panel-html.ts`),
4. releases its claim on the folder's child, which is killed once no owner is
   left for that folder — the inline completion provider holds a claim from its
   first request until the extension deactivates
   ([the inline completion note](2026-12-15-inline-completion.md)), so a folder
   that has served a completion keeps its child after the panel closes.

One panel per workspace folder, keyed by folder path; running the command
again reveals the same panel. The map slot is claimed with the panel before the
child starts, because the CLI cold start takes seconds and a second command
during it would otherwise pass the "already open" check and spawn a second
server that the first panel's close would then stop.

The owner id the panel releases is per panel (`panel:3`), not one shared
`"panel"` constant. With a shared id, a panel disposed during the cold start
reaches its late `release(key, "panel")` after a new panel has opened in the
same folder: that release empties the owner set of the new entry, stops the
child the new panel just started, and the new panel's next `acquire` returns
undefined, so its panel is disposed — the second open fails for no reason.
`closeSession` also ignores a dispose event from a panel that is no longer the
session's, so a stale panel cannot delete a newer session.

On Windows the spawn goes through a shell: the npm shim is `nanopi.cmd`, which
libuv does not find by name without one. Going through `cmd.exe` moves the
splitting to the shell, so `spawnSpec` joins command plus args into one quoted
command line (`C:\Users\First Last\...\nanopi.cmd` is a real path when the
user name has a space) instead of passing the argv array. The failure rejection
hangs off the child's `close`, not `exit`: `exit` fires once the process is
gone while the piped stderr may still hold the child's diagnostic, which is the
whole content of the error message for a fast failed start.

`nanopi webui -p 0` is now accepted (`parseWebuiPort` in
`packages/coding-agent/src/modes/webui/webui-server.ts`, digits only so
`-p 0.5` / `-p 0x2071` still exit instead of starting on an arbitrary port). The banner already
reported `server.address()`'s real port, so nothing else on the CLI side had
to move. The extension needs the OS-assigned port: two windows on the fixed
5335 would collide, and a panel cannot pick an arbitrary "next free" port
without racing another process that does the same thing.

The Visual Studio package is described in [Native NanoPi chat in Visual
Studio](2026-12-17-visual-studio-native-chat.md).

## Alternatives considered

- **One VSIX for both editors.** Rejected, see Problem: the installation target
  differs and the two halves share no code, so the combined archive would be
  two unrelated packages with one publish step.
- **Run the agent in the extension host and talk to the webview over
  postMessage.** Rejected: the extension host's Node version trails the
  `engines` floor of `>=24.0.0`, and it would need a transport abstraction in
  `packages/webui/src/lib` — the prerequisite the desktop-shell note
  (`rejected/architecture/2026-10-27-desktop-shell-webview-engine.md`) says is
  only worth doing together with a host that uses it.
- **Fixed port 5335 in the shell.** Rejected: this is the collision `-p 0`
  removes, and it would make a second window fail to start.
- **Open the webui with `vscode.env.openExternal` instead of a webview.**
  Rejected as the starting point: it leaves the user in a browser tab, which is
  what the panel is meant to avoid. The webview is the smaller ask.

## Consequences

- The extension source imports no agent code and adds no dependency to the CLI
  beyond `-p 0`; the release VSIX bundles the plugin-SKU `nanopi.js` and runs
  it through `node` ([VSIX bundles the plugin-SKU bundle](2026-12-18-vsix-bundles-plugin-single-file.md)).
  The webview panel is created with `enableScripts: true`, which looks
  like it contradicts keeping the token out of script context, but it is what
  makes the panel render at all. VS Code writes the webview document into an
  iframe whose `sandbox` token list comes from the panel options
  (`webview/browser/pre/index.html`: `if (options.allowScripts)
  sandboxRules.add('allow-scripts')`), and a sandboxed frame's own nested
  iframes inherit its tokens. With `enableScripts: false` the webui's HTML
  loads but none of its JavaScript runs — the SPA reads the token from the URL
  and then renders, so the panel is a blank page and `-p 0` has no user. The
  token still never reaches an evaluated context in *our* document: the panel
  document holds only the iframe, and its `default-src 'none'` CSP covers that
  document, not the nested frame, which runs the webui's own policy.
- The panel's iframe is a cross-origin frame (`vscode-webview://` →
  `http://127.0.0.1`). If VS Code's CSP rewriting rejects that on a given
  release, the fallback is the built-in Simple Browser (`vscode.open` on the
  launch URL), not a frontend change.
- Anything that needs the server to know which file the editor is showing
  (open-file links, "@ selection") is not in this version. It would need the
  webui's frontend to call back out, which is the transport work the note
  above keeps out of scope.
- Editor inline completion is a separate provider on the same child process:
  [the inline completion note](2026-12-15-inline-completion.md).
