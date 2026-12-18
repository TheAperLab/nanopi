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

The WebUI resolves terminal mentions in typed input before formatting any
file attachments. A deferred send checks the session revision captured at
submit time. Selecting a different session invalidates the revision, including
when the user returns to the original session before the terminal replies.
A background transcript refresh for the same session preserves it.

The VS Code iframe restricts editor messages to the parent window and its
recognized Webview origin. It acknowledges context by request ID after
queuing the card. The extension retries after a reload until acknowledgment
or timeout, and leaves a comment thread open if delivery fails.

Visual Studio snapshots the context list at send time. Rejected drafts restore
that list with the original files and the resolved terminal snapshot. The
terminal connection continues while the chat pane is visible, and the scratch
terminal retains the actual output tail with a separate truncation flag.

## Alternatives considered

- **Freeze session navigation during a terminal request.** This simplifies
  dispatch ownership. Users can navigate immediately when a revision check
  cancels the pending send.
- **Treat Webview post success as delivery.** It avoids an acknowledgment
  message. VS Code can post before the iframe installs its listener, so the
  extension needs the composer to confirm receipt before closing an annotation.

## Consequences

- Requests can time out when the editor panel is slow to load. The extension
  then reports delivery failure and the annotation remains available to retry.
- A long output shows its newest data plus a truncation marker. The terminal
  display and both IDE context formats carry the flag through their own limits.
- The submit boundary and truncation are covered by
  `packages/webui/test/context.test.ts` and
  `packages/coding-agent/test/webui-terminal-tree.test.ts`. The Visual Studio
  panel behavior still needs a Windows IDE run.
