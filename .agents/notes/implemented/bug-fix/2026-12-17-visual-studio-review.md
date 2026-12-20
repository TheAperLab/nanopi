# Agent Note: Visual Studio draft and daemon contracts

Status: implemented

## Problem

The Visual Studio client could clear chat and approval edits before it knew
the outcome of a request. Its file pane could overwrite a newer version on
disk. Page cancellation could interrupt project synchronization after the
daemon changed directories. Provider settings and model discovery also used
shared daemon endpoints with mismatched settings and credential fields.
In PR #83, repeated status updates could erase an OAuth answer or a session
rename draft. Cancelling or timing out a login could leave its button disabled
or interrupt a login started by another client.

## Decision

The chat composer takes a snapshot after its attachments finish loading. It
clears that snapshot on the daemon's `session_assigned` event if the composer
still holds the same draft. The activity poll can retry a followed turn until
a terminal stream event arrives. Project changes and history loading use the
connection lifetime so closing Settings leaves the client and daemon on the
same project. New sends wait for project and mode changes to finish.

The diff window preserves modified text when a card settles or the window
closes. File-change approvals require the daemon's snapshot approval header.
The file pane keeps drafts by path and saves with the fingerprint returned by
`/fs/read`. A versioned save compares bytes within the same mutation queue
that edit and write tools use. A conflicting save preserves the draft for the
user and reloads the file from disk.

The per-model reasoning endpoint owns saving and clearing thinking overrides.
A provider account model patch retains image input when the field is omitted.
Discovery passes the selected credential to the common model-listing reader.
Requests with an API key or configured headers use HTTPS and fail on redirects.
The reader still supports HTTP for keyless local endpoints.

Visual Studio uses the daemon's `reused` response to decide whether it owns an
OAuth flow. The start request uses the daemon connection lifetime, and a new
card can join an in-flight request for the same provider. Only a current card
can attach the result, so finishing login leaves an open provider form intact.
Closing Settings stops polling. Cancelling a flow owned by Visual Studio
stops that flow's poll and checks for a terminal daemon status with a
separate deadline. A missing flow clears the local card and refreshes provider
status. A failed cancellation keeps the card available for retry. At the polling
deadline the login button also becomes available when cancellation cannot be
confirmed. Every completion checks the registered flow before clearing the card.
The prompt editor stays in place while the prompt ID is unchanged. The daemon
publishes `prompt.id` in the status response and accepts an answer only when
its `prompt_id` matches the pending prompt. On acceptance the client retires
the editor immediately and ignores snapshots that still contain the answered ID.
The session sidebar reuses the active rename editor across list refreshes.

The workspace owns the joinable tasks for editor callbacks and daemon
startup and cleanup. Package disposal joins outstanding cleanup before the
workspace is released. This lets cleanup reach the UI thread even when
Visual Studio is synchronously waiting for the package to dispose. Chat
stream callbacks still queue their UI updates and finish each update before
processing the next event.

## Alternatives considered

- Clear the chat composer on dispatch and restore its text on errors. This keeps
  the send path short but needs separate recovery for edits made during session
  creation. The accepted event gives draft cleanup one place to check ownership.
- Reuse the server's denial response as the draft store. It keeps the reply
  contract self-contained while the request is live. The response cannot
  recover draft text if approval settles before the reply reaches the client.
- Close the OAuth card as soon as cancellation is sent. This makes dismissal
  immediate, but the daemon acknowledges only the request to stop. Confirming
  the flow's final state also handles a browser authorization that completes
  during cancellation.
- Recreate the OAuth editor and copy its current value on each status update.
  This keeps rendering in one path but still moves focus and requires copying
  any password entered in the prompt. Reusing the editor avoids both effects.
- Suppress another answer in the client after an acknowledgement. This handles
  a repeated click on the visible editor. A delayed answer can still reach the
  daemon after another client has advanced the flow.
  The daemon can reject that answer when it names the earlier prompt ID.
- Keep the file editor's last-read contents in the UI and compare before
  posting. This gives feedback without changing the API, but only the daemon can
  order the comparison with its other file writes.
- Keep plain cleanup tasks and await them during disposal. This preserves
  asynchronous cleanup. Synchronous package disposal requires joinable tasks
  to let that cleanup reach the UI thread.

## Consequences

File drafts live in the tool window's memory. The mutation queue orders saves
within the daemon and the fingerprint detects external changes already on disk
when validation runs. An external editor can still race the interval between
validation and the write. Credentialed discovery requires a direct HTTPS model
endpoint. An OAuth cancellation can take up to five seconds to confirm. A flow
started by another client can continue after Visual Studio dismisses its card.

## Verification

- packages/coding-agent/test/webui-run-mode.test.ts covers versioned saves and
  preserving model image input during an unrelated PATCH.
- packages/coding-agent/test/webui-thinking-level.test.ts covers clearing a
  model's override and restoring the active session's default.
- packages/coding-agent/test/model-listing.test.ts covers the transport and
  redirect settings without sending credentials over the network.
- packages/coding-agent/test/webui-oauth-login.test.ts covers the daemon's
  flow reuse, prompt IDs, rejection of stale answers, and cancellation. The
  Windows host is needed to verify prompt focus and close/reopen in WPF.
- [Native Visual Studio chat](../feature/2026-12-17-visual-studio-native-chat.md)
  records the Windows packaging workflow and the installed-extension checks.
