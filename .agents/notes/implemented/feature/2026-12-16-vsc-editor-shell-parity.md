# Agent Note: Closing the VS Code shell's gaps against qwen-code's companion

Status: implemented

The current approval snapshot and workspace lifetimes are described in
[VS Code approval snapshots and workspace lifetimes](../bug-fix/2026-12-16-vsc-approval-and-lifecycle.md).

Ref #1132

## Problem

#1132 compared `plugins/vsc` (the thin shell of
[2026-12-15-vscode-webui-shell.md](2026-12-15-vscode-webui-shell.md)) with
qwen-code's `packages/vscode-ide-companion` and listed five gaps. Each one broke
a case a user hits in the first week:

- **A remote window could not load the panel at all.** `nanopi webui` listens on
  the extension host's loopback. In an SSH, Dev Container, WSL or tunnel window
  the webview renders on the client machine, so the iframe pointed at the
  client's own port and every request was refused.
- **A window reload lost the panel**, and the side bar had no entry: one command
  and one `WebviewPanel`, no serializer, no view container, no keybinding, no
  log command.
- **The diff was a dead end.** `vscode.diff` showed the change, but the answer
  still had to be given in the webui card, and the right side was read-only, so
  a change that was almost right could not be corrected before approving.
- **Only the extension's own child had editor state.** The channel URL went into
  the `nanopi webui` child's environment; a `nanopi` the user typed in an
  integrated terminal had no `NANOPI_IDE_ENDPOINT` and saw no editor.
- **The snapshot was pulled once per run and held one thing**: the open file
  list, with no caret and no selection, and by the time a turn started it could
  already be stale.

## Decision

Five changes, none of which puts editor code inside the CLI: the daemon HTTP
API and the two existing extension points (the loopback channel and the
permission gate) carry all of it.

**A remote window forwards the port through `asExternalUri`.**
`src/remote-url.ts` decides when a URL needs forwarding (`vscode.env.remoteName`
is set) and checks what `asExternalUri` answered. The launch URL carries the
daemon's bearer token, so the forwarded URL must still be on loopback
(`127.0.0.1` / `localhost`), must not be an IPv6 literal (the webview CSP cannot
name one), and must carry the same token. A URL that fails any of the three is
refused: the panel shows the loopback URL and an error, because loading a relay
origin would hand the token to a third-party host. The extension host keeps the
loopback URL everywhere else — `/chat/permission/change` and the answer POST
are co-located with the daemon.

**The panel became a surface, and got the declarations a shell needs.** An
`editor` tab panel and the Activity Bar webview view differ only in how they are
revealed and torn down, so `Surface` wraps both and `showPanel` runs one startup
path for either. The manifest gains a view container and view
(`nanopi.webui.sidebar`), `nanopi.openWebUiSidebar`, `nanopi.showLogs`,
`nanopi.diff.accept` / `nanopi.diff.cancel` in `editor/title` and the palette,
a `ctrl+shift+l` / `cmd+shift+l` keybinding (gated by `!editorTextFocus`, so it
does not take the default `editor.action.selectHighlights` away), and a
`jsonValidation` entry that
points at `dist/schema/settings.schema.json`. That schema is not a second copy:
`scripts/build.mjs` copies the generated
`packages/coding-agent/schemas/settings.schema.json`. A window reload restores
the panel through `registerWebviewPanelSerializer("nanopi.webui", …)`, which
runs the same `showPanel` so a restored tab is a working webui rather than an
empty one.

**The diff tab answers the card.** `nanopi.diff.accept` sends the same
`allow_once` the card's allow button sends, `nanopi.diff.cancel` sends `deny`,
and both drop the diff's virtual documents so the tab cannot answer twice. Both
are gated by `nanopi.diff.focused`, which is read from the active tab on every
tab event rather than raised by an opening and cleared by an answer: a boolean
set on open stays true for a tab the user closed by hand, and the accept
keybinding then takes `ctrl+s` away from every editor in the window while the
save it intercepts does nothing. The accept keybinding also requires
`editorTextFocus`, so it only fires from the diff's own editor.

A diff reopens its right-hand document from the `{ path, query }` pair the URI
was built from (kept on `OpenDiff.right`), not by splitting `rightKey` back
apart: the key is `${query}\u0000${path}`, so a split read in `[path, query]`
order puts the two halves in each other's place and the reopened document comes
back empty.

**An accepted change can carry corrected text.** The right-hand side is made
writable for the session
(`workbench.action.files.setActiveEditorWriteableInSession`); when the user
accepts, the text they left in that buffer travels with the approval as
`content` on `POST /chat/permission`, and when no prompt is pending it goes in
by the call's id on `POST /chat/permission/content` instead. The gate does not
always prompt: `allow_session` on the tool, or a verdict the model gave for the
class, lets the next call through without a card, and a text that rode only on
the prompt's answer would be dropped there — the model's version would run after
the user approved a different one. `GET /chat/permission/change` answers the
call's `call_id` so the diff knows which call to file the text under. The daemon
does not write it itself:
`withAcceptedContent`
(`packages/extra/src/accepted-change.ts`) rewrites the call's arguments — `write`
takes the text as its body, `edit` becomes one replacement whose `oldText` is the
whole current file, which the matcher finds exactly once by construction — and
the tool still writes the file. A text the call cannot carry (an unreadable or
empty file, a non-file tool, past `MAX_ACCEPTED_CHARS`) is a block with the
reason, never a silent fallback to the model's version: that would write
something the user did not approve.

Two things the same answer has to carry besides the text. The left side of the
diff travels with it as `shown`: the whole-file `oldText` replaces the file
whether or not it still looks like what the user saw, so the call is refused when
the file on disk no longer holds `shown` — a write the model made again in the
same turn, or another process, is no longer lost silently. And the file is read
the way the edit tool reads it (`decodeFileForEdit`: UTF-8, fatal, BOM kept, line
endings normalized), because decoding as `utf8` turned a UTF-16 file into U+FFFD
and the whole-file `oldText` never matched, refusing a text where the tool would
have refused the file itself. A rejection carries the corrected text too: the
call stays refused, but the text the user fixed is filed under its id instead of
being dropped.

**The channel pushes, and the snapshot has the caret.** The listener now owns a
per-folder lifetime rather than a per-child one, because its URL also goes into
the folder's integrated terminals through
`context.environmentVariableCollection.getScoped({ workspaceFolder })`
(`applyAtProcessCreation` and `applyAtShellIntegration`). A `nanopi` typed in a
terminal is not this shell's child, so the terminal environment is the only way
it can know the editor exists; a closed panel must not take that away. Every
folder open at activation starts its channel at that point — the consumer can be
a CLI typed in a terminal alone, which opens nothing that would start one — and
the collection is `persistent = false`: it names a port of this window, and a
cached value would hand the next window's terminals a dead endpoint. The
listener answers two routes: the old `GET /ide/context` pull, and
`GET /ide/context/events`, an SSE stream that pushes a fresh snapshot on tab, and
on caret and selection changes, coalesced by the extension's own listeners. The
snapshot still holds no state: it is computed by the editor at that moment.
`packages/extra/src/ide-context.ts` pulls once and then follows the stream,
reading the latest snapshot at `before_agent_start`; the section now also names
the caret and quotes the selected text (cut at 2 000 characters), one-based so
the model can open the same place with `read`.

## Alternatives considered

- **Put the forwarded URL behind a relay-safe token in the query.** Rejected: the
  daemon checks one token against the whole query string, and minting a second
  credential for forwarded traffic means a second auth path in the daemon. VS
  Code's port forwarding already keeps the forwarded address on the client's own
  loopback; the fix is to check that, not to weaken the token.
- **Write the accepted text straight to disk from the extension.** Rejected: it
  would be a second writer next to the tool, with its own line-ending, BOM,
  mutation-queue and read-snapshot behaviour, and the call the model asked for
  would then report a diff that no longer describes what happened. Rewriting the
  arguments keeps the tool the only writer.
- **Make the accepted text a new tool invocation** (call `write` with the edited
  content after allowing). Rejected: the gate would have to answer the original
  call as blocked and schedule a replacement, and the model would see a call
  whose result it never requested.
- **Keep the diff read-only and only add accept/cancel.** Simpler, and it is
  what qwen does for web-shell permission diffs. Rejected because the card's own
  patch is where a correction is most often needed (one wrong line in a large
  change), and the write-back path is what makes the buttons worth having.
- **Keep the pull and re-pull per run.** Rejected: the pull is one round trip
  per run against a channel that already knows about every change in between,
  and between two turns the snapshot goes stale. The pull stays only for the
  first run, before the stream's first event arrives.
- **Write the channel URL into a lock file (qwen's `~/.qwen/ide/<port>.lock`).**
  Rejected in #1125 and still: it needs a directory to clean up after a crash
  and a "which window owns this port" rule. The terminal environment collection
  reaches a hand-typed CLI without touching the disk.
- **A separate `nanopi` binary shim that reads the lock file.** Rejected for the
  same reason, and it would put a second discovery mechanism in the CLI next to
  the env var.

## Consequences

- `plugins/vsc/src/extension.ts` now holds one startup path for both surfaces,
  the diff answer path and the channel lifetime; `src/ide-channel.ts` gains a
  push stream and a `notify()` the extension's listeners call. A plugin test
  that greps the extension source still works, and `panel-options.test.ts` pins
  the new registrations.
- The channel's token is per folder and per window, and now lives as long as the
  folder is open rather than as long as one child runs. It is in the integrated
  terminals' environment, so a command the user runs there can read the editor's
  open files. That is the point of the change, and it is why the CLI still drops
  `NANOPI_IDE_ENDPOINT` from everything it spawns for the model
  (`withoutSessionEnv`), so the model's own commands never carry it.
- A session started from a terminal in the window has the same editor state the
  panel's child has; one started from a shell elsewhere (an external terminal, a
  CI job) still has none.
- `POST /chat/permission` accepts one more field, `content`, and
  `POST /chat/permission/content` takes the same text by the call's id without
  answering a prompt. A client that sends neither behaves exactly as before, so
  the webui card and the TUI dialog are unchanged.
- The listener is dropped when the last child in a folder goes away, so the child
  that replaces it starts its own instead of publishing the dead endpoint: a
  side bar view replacing a panel in the same folder would otherwise run against
  a port nothing listens on, and every diff it opens would report the change as
  no longer pending.
- The diff's right-hand side is writable and its buffer holds user edits until
  the answer; the file on disk is untouched until the tool runs, and only the
  `allow_once` / `deny` answers are ever sent by the commands.
- The panel's `asExternalUri` call is per panel show, not cached: a restarted
  extension host forwards a fresh port, and `asExternalUri` itself warns that its
  answer can go stale.
- The selection rides in the prompt: a large selection is cut at 2 000 characters
  and says so, and the section is rebuilt per run, so a selection change shows up
  as a system-section diff rather than as a new message.
- The `jsonValidation` schema only covers what `packages/coding-agent`'s settings
  schema covers; the project's `nanopi`-specific extension settings are not in it
  (they are not the daemon's settings).

## Verification

- `plugins/vsc/test/remote-url.test.ts` — only a remote window forwards; a
  forwarded loopback URL with the same token is used as given; a relay origin,
  an IPv6 literal and a URL that lost the token are refused.
- `plugins/vsc/test/ide-context.test.ts` — the caret and selection ride along,
  a caret with no active file and a collapsed selection are dropped, and the
  selection is cut at the cap.
- `plugins/vsc/test/ide-channel.test.ts` — the event stream opens with the
  snapshot, pushes a new one on `notify`, is behind the same token, and ends when
  the channel closes.
- `plugins/vsc/test/change-diff.test.ts` — accept answers `allow_once`, cancel
  answers `deny`, an edited right side travels as `content` while an unedited one
  does not, the left side of the diff travels as `shown` on either answer, a
  stale card comes back false, the change carries the call's id and the text
  goes in against it with no prompt pending, and either side of an opened diff
  finds its card.
- `plugins/vsc/test/panel-options.test.ts` — the serializer, the view provider,
  the log and diff commands, the `asExternalUri` check, the terminal environment
  collection, and the push fan-out are all registered; a failed answer is
  reported and the diff stays answerable, and `setContext` is only sent when the
  diff focus actually changed.
- `packages/extra/test/accepted-change.test.ts` — `write` takes the text, `edit`
  becomes one whole-file replacement (BOM stripped, line endings normalized), a
  UTF-16 file is refused with the tool's reason, a file moved since the diff was
  shown is refused, a text that cannot be applied is a refusal, and a reject
  keeps the corrected text; the broker hands the accepted text over once and
  drops it on a session shutdown.
- `packages/extra/test/ide-context.test.ts` — the cursor and selection normalize
  and render, the SSE parser splits frames, a chunk that ends mid-frame is left
  in the buffer rather than consumed, and the watch keeps the latest snapshot
  and stops on demand.
- `packages/coding-agent/test/webui-ide-context.test.ts` — a real webui server: a
  pushed snapshot reaches the next turn's prompt (files, caret, selection), a
  closed tab drops the section, an accepted `edit` writes the accepted text, an
  accepted `write` writes the accepted body, a reject keeps the text and leaves
  the file alone, and a text whose `shown` no longer matches the file is refused.
