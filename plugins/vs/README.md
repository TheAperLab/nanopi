# Visual Studio shell (future target)

A Visual Studio 2022+ extension that brings nanopi into the IDE is a future
goal. Nothing is implemented here yet.

## Native C# UI, not a hosted page

The Visual Studio shell draws its own UI in C#: WPF inside a tool window (or a
VisualStudio.Extensibility remote UI), not a WebView2 page. The VS Code shell in
[`../vsc`](../vsc) reuses the `nanopi webui` page because a VS Code webview and
the browser are the same engine and the same document; Visual Studio has no
equivalent, and hosting a browser to run a Next.js SPA inside an IDE that is
itself a WPF shell buys both a second rendering stack and the CSP/sandbox
trouble the VS Code panel already works around.

So Visual Studio's UI is C# code in this repository, built as a Visual Studio
VSIX (`.vsix` declaring a `Microsoft.VisualStudio.*` SKU, with .NET assemblies).
It does not reuse `plugins/vsc` or `packages/webui` components, and the two
shells share no code: a VS Code VSIX declares `Microsoft.VisualStudio.Code` and
carries a Node extension host, and installing one in the other fails with
`NoApplicableSKUsException`.

What both shells share is the daemon's HTTP API — the same surface the webui
page reads. The C# side is a client of it:

- start `nanopi webui -p 0` with the workspace root as cwd and parse the
  `Open: http://127.0.0.1:<port>/?token=<hex>` line from its output,
- call `/chat`, `/models`, `/sessions`, `/approval_mode` and the rest with
  `Authorization: Bearer <token>`,
- render the permission card from the `permission_request` event, which carries
  the unified patch for an `edit`/`write` call: in non-yolo mode the C# UI shows
  that diff and writes only after the user clicks approve, because the daemon
  has not changed anything when it asks,
- post the editor's open files to `/ide/context` so the model sees what the user
  is working in,
- stop the child when the tool window closes.

Pushing live IDE state (cursor, selection) back to a CLI session is a separate
discussion; the open-file list is a snapshot the daemon reads when it builds a
turn's prompt.

## Build requirement

The Visual Studio side needs the .NET SDK and MSBuild on Windows, neither of
which is in this repository's CI, so it lands only together with a way to build
and test it.
