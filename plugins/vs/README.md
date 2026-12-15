# Visual Studio shell (future target)

A Visual Studio 2022+ extension that loads the same `nanopi webui` page in a
WebView2 tool window is a future goal. Nothing is implemented here yet.

Why this is a second shell rather than a second build target of
`plugins/vsc`: a VSIX built for VS Code declares
`Microsoft.VisualStudio.Code` as its installation target and carries a Node
extension host, while a Visual Studio VSIX declares a
`Microsoft.VisualStudio.*` SKU and carries .NET assemblies. Installing one in
the other fails with `NoApplicableSKUsException`, and the two share no code.
What they do share is the webui page served by `nanopi webui`, which is what
both shells host.

The VS Code shell in [`../vsc`](../vsc) is the reference for the contract the
Visual Studio shell has to meet:

- start `nanopi webui -p 0` with the workspace root as cwd and parse the
  `Open: http://127.0.0.1:<port>/?token=<hex>` line from its output,
- show that URL in a webview (WebView2) whose CSP allows only that loopback
  origin,
- stop the child when the tool window closes.

The Visual Studio side needs the .NET SDK and MSBuild on Windows, neither of
which is in this repository's CI, so it lands only together with a way to
build and test it.
