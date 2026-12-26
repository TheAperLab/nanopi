# Agent Note: Native NanoPi chat in Visual Studio

Status: implemented

## Problem

A Visual Studio user needs to review and edit a proposed change without
leaving the IDE. The VS Code artifact targets a different extension host, and
the run, permission, and completion state already lives in the daemon.

In a short editor pane, a long plan or several draft attachments can consume
the available height and push the composer controls below the viewport.

## Decision

`plugins/vs` uses a WPF tool window and Visual Studio's native differencing
and editor APIs. `Workspace` owns the context listener and a single startup
task for `nanopi webui -p 0` in the current solution or folder. Chat and editor
completion await that startup task. The listener has its own token and
outlives a daemon restart, so a terminal that already inherited the URL can
continue to read editor state. Changing the executable replaces the daemon
startup task and cancellation token within the same workspace. Changing the
workspace closes the previous channel.

The WPF sidebar uses the same file and scratch terminal APIs as the browser.
The terminal pane sends one command at a time over `/terminal` with the
existing daemon bearer token. The separate interactive IDE terminal takes
editor context from its environment. Model discovery and account edits use the
provider endpoints that persist settings for the browser and CLI.

Chat turns read the HTTP event stream using their own request IDs. Changes
carry the permission card's session and request IDs. The left diff buffer is
the daemon's captured version, and the editable right buffer is sent as
`content` when it differs from the proposed text. The daemon stays responsible
for the file version check and the actual write.

[Visual Studio draft and daemon contracts](../bug-fix/2026-12-17-visual-studio-review.md)
describes how the editor keeps drafts and synchronizes state across requests.

The native tool window and the Web UI inside VS Code give the transcript and
composer the same column width and gutters. Above the composer, alerts and
approval cards share a scroll area. Attachments and the draft input also have
height limits, so each region can scroll while Send and the model picker remain
within reach. The Web UI uses the existing keyboard-aware `--app-height`
value, with the iframe viewport as its fallback. WPF measures the tool window
itself.

The Windows PR and manual workflow exports the Web UI palette, locale strings,
greeting data, and Shiki grammars and themes, builds the plugin-SKU single-file
bundle, and packages both before compiling the WPF VSIX. The native renderer
reads the shared data and produces WPF elements. The workflow checks the
packaged grammar engine and validates the manifest's VSPackage and MEF assets
before uploading the VSIX. The VSIX runs the bundled `nanopi.js` through `node`
by default when the executable option is empty, falling back to `nanopi` on
`PATH` when no bundle is present
([VSIX bundles the plugin-SKU bundle](2026-12-18-vsix-bundles-plugin-single-file.md)).
Each package must contain
the AMD64 and ARM64 installation targets for Community, Pro, and Enterprise,
along with the native Onigwrap library for each architecture.

## Alternatives considered

- An embedded WebView2 could run the browser chat directly and share its
  renderer. Native WPF keeps the tool window in Visual Studio's rendering and
  input stack and can host its editable diff control.
- A daemon per feature could isolate inline completion from chat failures.
  One process per workspace lets both use the same runtime, model settings,
  and credentials, with one port and a single restart path.
- A wrapper for the standard Visual Studio terminal could inherit the
  channel. A shell launched by the extension can carry the endpoint on its
  own environment block and can run the full interactive CLI.
- One scroll area could hold the entire composer and provide room for taller
  cards. Keeping the controls below the scroll areas lets users stop a turn
  or open the model picker while viewing another part of a long card.

## Consequences

The provider catalog, approval semantics, and saved conversations share the
existing daemon contracts. Visual tokens and Markdown assets follow the
browser definitions at build time. CSS layout and WPF measurement have their
own implementations, so layout changes still need a Visual Studio check. The
VSIX build verifies registration and packaging, and the installed extension
needs an interactive Visual Studio host to verify the tool window and editor.

## Verification

- `.github/workflows/build-visual-studio.yml` builds the Windows package and
  validates the manifest and packaged assets before uploading it.
- `plugins/vs/README.md` describes the installed extension checks for the
  conversation stream, approval, inline completion, and editor context.
