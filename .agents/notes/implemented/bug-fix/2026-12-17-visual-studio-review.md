# Agent Note: Visual Studio draft and daemon contracts

Status: implemented

## Problem

The Visual Studio client could clear chat and approval edits before it knew
the outcome of a request. Its file pane could overwrite a newer version on
disk. Page cancellation could interrupt project synchronization after the
daemon changed directories. Provider settings and model discovery also used
shared daemon endpoints with mismatched settings and credential fields.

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

## Alternatives considered

- Clear the chat composer on dispatch and restore its text on errors. This keeps
  the send path short but needs separate recovery for edits made during session
  creation. The accepted event gives draft cleanup one place to check ownership.
- Reuse the server's denial response as the draft store. It keeps the reply
  contract self-contained while the request is live. The response cannot
  recover draft text if approval settles before the reply reaches the client.
- Keep the file editor's last-read contents in the UI and compare before
  posting. This gives feedback without changing the API, but only the daemon can
  order the comparison with its other file writes.

## Consequences

File drafts live in the tool window's memory. The mutation queue orders saves
within the daemon and the fingerprint detects external changes already on disk
when validation runs. An external editor can still race the interval between
validation and the write. Credentialed discovery requires a direct HTTPS model
endpoint.

## Verification

- packages/coding-agent/test/webui-run-mode.test.ts covers versioned saves and
  preserving model image input during an unrelated PATCH.
- packages/coding-agent/test/webui-thinking-level.test.ts covers clearing a
  model's override and restoring the active session's default.
- packages/coding-agent/test/model-listing.test.ts covers the transport and
  redirect settings without sending credentials over the network.
- [Native Visual Studio chat](../feature/2026-12-17-visual-studio-native-chat.md)
  records the Windows packaging workflow and the installed-extension checks.
