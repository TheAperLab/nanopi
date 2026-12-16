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
- open a loopback listener for the editor state the CLI session reads, and pass
  its URL in `NANOPI_IDE_ENDPOINT` (`http://127.0.0.1:<port>/?token=<uuid>`):
  in the child's environment, and — so a `nanopi` the user types in the tool
  window's terminals sees the editor too — in the terminals' environment
  (`environmentVariableCollection`). The listener answers `GET /ide/context`
  (one snapshot) and `GET /ide/context/events` (an SSE stream that pushes a new
  snapshot on every tab, caret or selection change); a session pulls the first
  run and then reads the pushed snapshot. A session started outside the
  editor's environment has no editor state,
- stop the listener when the tool window closes.

The listener outlives the CLI child and covers its terminals, so the token is
per window rather than per child, never written to disk, and there is no lock
directory to clean up.

## Build requirement

The Visual Studio side needs the .NET SDK and MSBuild on Windows, neither of
which is in this repository's CI, so it lands only together with a way to build
and test it.
