# Agent Note: Editor selection, terminal output and code comments as chat context

Status: implemented

## Problem

The editor shells could see the active file and selection through the IDE
channel, but there was no way for a user to take a concrete piece of code,
terminal output or inline code comment and attach it to the next chat message.
The reference Antigravity workflow has three entry points:

- add the selected editor text to chat (Cmd/Ctrl+L),
- attach a terminal selection or its latest output (Cmd/Ctrl+L with terminal
  focus, or `@terminal` in the prompt),
- add a code annotation from the gutter `+`, a shortcut (Ctrl+Alt+M), the
  editor context menu or command palette.

The chat wire (`POST /chat`) only accepts a message string and images. A new
wire field would touch the daemon, every webui client, and saved transcripts;
the features are editor UI affordances whose content can be rendered into the
message text instead.

## Decision

Both shells keep a queue of context items above the composer and serialize the
queue into the next user message on send. The queue clears when the message is
sent or the session/draft resets.

**Webui owns the formatting and the composer UI.** A context item is a
selection, a terminal snapshot, or a comment draft. `packages/webui/src/lib/context.ts`
normalizes incoming items, keeps terminal output to the newest 8,000
characters, fences quoted text with at least four backticks, and renders
localized sections. `packages/webui/src/components/composer.tsx` shows
removable cards; comment cards have an inline editable instruction; typing
`@terminal` picks an open terminal from the editor host and turns it into a
terminal item. A literal `@terminal` left in the sent text is resolved once
more in `app-client.tsx` so pressing Send without using the picker still
attaches the active terminal.

**VS Code extension supplies editor context over the existing webview bridge.**
`plugins/vsc/src/panel-html.ts` already forwarded the permission card's
`nanopi:open-diff` message. The bridge now also forwards
`nanopi:embed-ready` and `nanopi:request-terminals` from the iframe, and
relays host-tagged payloads (`nanopi:add-context`, `nanopi:terminals`) back
into the iframe with the webui origin as the message target. The extension queues host messages until the SPA announces it is ready, so a
command invoked before the panel opens still reaches the composer. It answers
`nanopi:embed-ready` with `nanopi:host-ready`; the webui keeps the context cards
and `@terminal` picker disabled until that handshake, so a standalone browser or
unrelated iframe exposes no editor affordances and a typed `@terminal` sends as
ordinary text without probing terminals.

`plugins/vsc/src/terminal-tracker.ts` listens to VS Code shell-integration
events (`onDidStartTerminalShellExecution`,
`onDidEndTerminalShellExecution`, `onDidChangeTerminalShellIntegration`) and
keeps the latest command line, cwd, exit code and rolling 8,000-character
output per terminal. The runtime API is probed so older VS Code hosts simply
report no execution data. Terminal selection uses the direct selection API
when a host exposes it, otherwise copies the active selection with a sentinel
so an empty selection cannot pick up stale clipboard text, and always restores
the clipboard.

Commands and keybindings in `plugins/vsc/package.json`:

- `nanopi.addSelectionToChat` in the **NanoPi** editor context submenu and
  Cmd/Ctrl+L with `editorTextFocus && editorHasSelection`.
- `nanopi.addTerminalSelectionToChat` in `terminal/context` and Cmd/Ctrl+L
  with `terminalFocus`.
- `nanopi.commentForSelection` in the editor context submenu and Cmd/Ctrl+Alt+M
  with `editorTextFocus`. A `CommentController` supplies the gutter `+`;
  `comments/commentThread/context` exposes **Add Comment to Chat**, which
  queues the comment item and disposes the editor thread.

**Visual Studio mirrors the behavior through its WPF composer.**
`plugins/vs/Chat/ChatContext.cs` defines the matching context item, card
renderer and prompt formatter. `ChatView` renders `ContextCards` above the
prompt, lets comment drafts edit inline and removes cards with their `×`.
`Workspace.ActiveSelection` exposes the active `IWpfTextView` selection and
line range. `Commands.vsct` adds **NanoPi: Add Selection to Chat** and
**NanoPi: Comment for Selection** to the code editor context menu, with
Ctrl+L and Ctrl+Alt+M key bindings. The sidebar terminal tracks the latest
command's cwd, command, exit code and output; **Add to chat** queues it and a
literal `@terminal` in a sent prompt attaches the latest snapshot. This is
the Visual Studio adaptation because its integrated terminal has no shell
integration API like VS Code's.

## Alternatives considered

- **Add a context field to `POST /chat`.** Rejected: the daemon, browser UI,
  WPF client and persisted session format would all need a new message type,
  while the model already reads text. Splicing the context into the message
  keeps the existing wire and lets the transcript show exactly what was sent.
- **Auto-send the selection with a canned "explain this" prompt.** Rejected:
  adding context is a separate action from asking a question; the user often
  wants to add several snippets, type an instruction, or remove one before
  sending. The queue makes the pending content visible instead of firing a
  turn on every shortcut.
- **Fetch terminal output from the daemon instead of the editor host.**
  Rejected: the daemon only knows its own terminal, not the user's open VS Code
  terminals; shell-integration events live in the extension host. The webui
  asks its embedding host over the existing bridge and standalone browsers
  simply have no terminals to offer.
- **Use VS Code's clipboard-only terminal selection workaround without a
  sentinel.** Rejected: `workbench.action.terminal.copySelection` leaves the
  old clipboard untouched when there is no selection, so the previous clipboard
  would be attached as terminal text. The sentinel distinguishes the two cases
  and the original clipboard is restored.
- **Model code annotations as persisted editor comments.** Rejected: the queued
  annotation belongs to the next chat turn, not to the repository; keeping it
  in the composer lets the user edit or delete it and lets send clear it in one
  place.

## Consequences

- `@terminal` and queued context only work when the webui receives the editor
  host's ready handshake; the standalone browser UI hides the `@terminal` picker
  and context cards, and a typed `@terminal` sends as ordinary text without
  waiting on a terminal request.
- The editor plugin integration is a build component only enabled in the
  `plugin` flavor, which the npm CLI uses by default. A standalone full build omits the webui host bridge/context UI,
  open-in-editor, `@terminal`, and the permission change/content previews;
  coding-agent also moves `inline-completion` to the `plugin` flavor.
- Terminal context depends on VS Code shell integration for the command, exit
  code and output; selecting text still works without it.
- VS Code's gutter comment thread is created through the Comments API, so its
  input chrome follows VS Code's native comment widget; the queued draft itself
  is editable in the composer.
- The Visual Studio terminal adapter tracks the plugin's sidebar terminal run,
  not an arbitrary Visual Studio integrated terminal.
- Both extensions add a new editor context menu submenu and default key
  bindings; users can rebind them through the normal keyboard settings.
- The [PR #84 follow-up](../bug-fix/2026-12-18-editor-context-delivery.md)
  records the draft ownership, editor handshake and terminal snapshot rules.

## Verification

- `packages/webui/test/context.test.ts` covers normalization, the 8,000
  character tail, fences, prompt sections, malformed host items, and
  `@terminal` token detection/stripping.
- `plugins/vsc/test/context-item.test.ts` covers selection ranges, caps,
  terminal item metadata and tailing.
- `plugins/vsc/test/panel-html.test.ts` checks the extended bridge forwards
  ready/terminal requests and host payloads without a wildcard message target.
- `pnpm run check` validates TypeScript and the manifests.
  From `packages/webui`, run `pnpm exec vitest --run test/context.test.ts` for
  the WebUI context assertions.
