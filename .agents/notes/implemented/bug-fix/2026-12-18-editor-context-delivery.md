# Agent Note: Editor context follows the draft and its session

Status: implemented

## Problem

In [PR #84](https://github.com/TheAperLab/nanopi/pull/84), the WebUI scanned
serialized attachments for terminal control tokens and deferred selection of
the destination session until the terminal lookup completed. The Visual
Studio composer could drop annotations and terminal output during recovery.
VS Code also treated a queued host message as a successful attachment, even
if the view disappeared before rendering it.

Once the editor closes an acknowledged comment, the composer holds its only
copy. Session creation can fail before a turn owns the comment. The original
terminal picker also let the iframe select a terminal by ID, so the host could
send output before the user had chosen a terminal in VS Code.

## Decision

The [editor context feature note](../feature/2026-12-18-editor-context-actions.md)
describes the shared composer and prompt format. A VS Code composer can ask
the host to open its native terminal picker. The host builds the workspace
choices and checks the chosen execution's working directory again before
returning its snapshot. The composer attaches it as a card before send.

Switching conversations saves unsent text, files, images and cards under the
old conversation. The first send disables further submissions during session
creation. The composer keeps the submitted material until the chat stream
emits `session_assigned`. At that point it removes the portions of the draft
that the send consumed. A same-draft New Chat action explicitly clears the
current draft and rotates its ID.

Each draft owns its attachment reads as well as its parsed files and images.
Switching saves a draft even if its first file is still being read. A finished
batch updates that draft. Only the visible draft publishes changes to the
composer.

The VS Code iframe restricts editor messages to the parent window and its
recognized Webview origin. The extension binds its request to the advertised
draft ID. The composer validates that ID before adding the card and acknowledges
the request and draft together. A later draft declines pending deliveries to the
old draft. A comment thread stays open when delivery fails. VS Code retains the
sidebar document while hidden, so accepted cards return with the composer. A
failed panel invalidates its advertised draft so new editor actions can bind
to the replacement panel after restart.

Visual Studio snapshots the context list at send time. A failure before
`session_assigned` preserves the original text, files and resolved terminal
output for a manual retry, including a failure in the session allocation
request. If the draft is still open and unchanged, the resolved terminal card
replaces the typed mention in place. A failed allocation after navigating or
editing stores the snapshot under the workspace's new-chat composer. The
terminal connection continues while the chat pane is visible, and the scratch
terminal retains the actual output tail with a separate truncation flag.
The terminal cache carries the workspace that opened it, independently of the
command's reported working directory. Both attachment entry points verify the
workspace before taking a snapshot, including after changing Settings and
starting a new chat with the terminal pane still hidden.

## Alternatives considered

- **Resolve a typed terminal reference during send.** This saves a click, but
  the request can outlive the draft and choose output the user has never seen.
  A picker attaches the selected output as a card before the send.
- **Treat Webview post success as delivery.** It avoids an acknowledgment
  message. VS Code can post before the iframe installs its listener, so the
  extension needs the composer to confirm receipt before closing an annotation.
- **Keep the terminal list in the iframe.** This keeps the picker next to the
  prompt. An iframe can request a listed terminal by ID without opening that
  picker, so the host needs to collect the choice in native UI.

## Consequences

- Requests can time out when the editor panel is slow to load. The extension
  then reports delivery failure and the annotation remains available to retry.
- A long output shows its newest data plus a truncation marker. The terminal
  display and both IDE context formats carry the flag through their own limits.
- The submit boundary, workspace filtering, bridge and truncation are covered by
  `packages/webui/test/chat-draft-send.test.ts`,
  `packages/webui/test/attachments.test.ts`,
  `packages/webui/test/context.test.ts`,
  `plugins/vsc/test/context-item.test.ts`, `plugins/vsc/test/panel-html.test.ts`,
  `plugins/vsc/test/panel-options.test.ts`, and
  `packages/coding-agent/test/webui-terminal-tree.test.ts`. The Visual Studio
  panel behavior still needs a Windows IDE run.
