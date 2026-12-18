# Agent Note: Editor context follows the draft and its session

Status: implemented

## Problem

In [PR #84](https://github.com/TheAperLab/nanopi/pull/84), the WebUI scanned
serialized attachments for terminal control tokens and deferred selection of
the destination session until the terminal lookup completed. The Visual
Studio composer could drop annotations and terminal output during recovery.
VS Code also treated a queued host message as a successful attachment, even
if the view disappeared before rendering it.

## Decision

The [editor context feature note](../feature/2026-12-18-editor-context-actions.md)
describes the shared composer and prompt format. In the VS Code composer,
`@terminal` opens a list of terminal names from the panel's workspace. The
host checks the execution's working directory and returns output only for the
terminal the user chooses. The composer attaches the snapshot as a card before
the user can send it. A terminal lookup never clears the draft. Switching
conversations saves unsent text, files, images and cards under the old
conversation. The first send also reserves the composer while it allocates
a session, then releases it on failure or hands it over to the active turn.

The VS Code iframe restricts editor messages to the parent window and its
recognized Webview origin. The extension binds its request to the advertised
draft ID. The composer validates that ID before adding the card and acknowledges
the request and draft together. A later draft declines pending deliveries to the
old draft. A comment thread stays open when delivery fails. VS Code retains the
sidebar document while hidden, so accepted cards return with the composer.

Visual Studio snapshots the context list at send time. A failure before
`session_assigned` preserves the original text, files and resolved terminal
output for a manual retry. If the draft is still open and unchanged, the
resolved terminal card replaces the typed mention in place. The
terminal connection continues while the chat pane is visible, and the scratch
terminal retains the actual output tail with a separate truncation flag.

## Alternatives considered

- **Resolve a typed terminal reference during send.** This saves a click, but
  the request can outlive the draft and choose output the user has never seen.
  A picker attaches the selected output as a card before the send.
- **Treat Webview post success as delivery.** It avoids an acknowledgment
  message. VS Code can post before the iframe installs its listener, so the
  extension needs the composer to confirm receipt before closing an annotation.

## Consequences

- Requests can time out when the editor panel is slow to load. The extension
  then reports delivery failure and the annotation remains available to retry.
- A long output shows its newest data plus a truncation marker. The terminal
  display and both IDE context formats carry the flag through their own limits.
- The submit boundary, workspace filtering, bridge and truncation are covered by
  `packages/webui/test/context.test.ts`,
  `plugins/vsc/test/context-item.test.ts`, `plugins/vsc/test/panel-html.test.ts`,
  `plugins/vsc/test/panel-options.test.ts`, and
  `packages/coding-agent/test/webui-terminal-tree.test.ts`. The Visual Studio
  panel behavior still needs a Windows IDE run.
