# Agent Note: Workspace clients preserve the context of each operation

Status: implemented

## Problem

The browser dropped the file version returned by the daemon, so saving an old draft could overwrite an external update. A pending save could also clear newer input or update the preview of a different file.

The terminal reader consumes its first message as a handshake. The browser sent a directory command as that message, which left a restored tab's shell using the daemon's directory.

Both attachment readers joined the existing cells of an XLSX row in sequence. When the worksheet omitted B2, C2 appeared under column B. A separate request lifecycle issue in the Agent SDK kept the previous route's headers when the hook returned no request update.

## Decision

- Browser saves send the version returned by the previous read or save. A conflict keeps the draft visible. React keys the pane by path, and a completed save clears the draft only if it still matches the submitted text. The browser uses the same versioned write as the [Visual Studio pane](2026-12-17-visual-studio-review.md).
- The browser's terminal handshake names its working directory and any selected session. The daemon validates the requested directory within the launch workspace or the session workspace before starting the terminal. It reports a bad directory before reading commands. A session-only handshake used by the [Visual Studio terminal](2026-12-19-vs-terminal-reconnect-workspace.md) still uses that session's directory.
- XLSX extraction pads cells to their spreadsheet column references and uses sequential positions for cells without references. The existing text limit also applies to tabs inserted for omitted columns.
- The Agent SDK builds each request's header overlay from that request's hook result. An empty result leaves the configured default headers in place. Provider attribution continues to be merged in [request preparation](2026-11-10-attribution-headers-merge-in-prepare-request.md).

## Alternatives considered

- Disable editing while a save is pending. This avoids concurrent edits but prevents typing during storage delays and still needs separate protection when switching files.
- Send an empty terminal handshake followed by a directory command. This fits the existing message parser. The command would run against the daemon's selected workspace and could silently fail for a restored tab in a different workspace.

## Consequences

Ordinary saves use the daemon's version check. A rejected save leaves the editor available to copy or further edit the draft. Terminal directory errors surface before execution. Empty columns now take space in the attachment budget, which preserves alignment in the portion sent to the model.

## Verification

- `packages/webui/test/file-api.test.ts` checks version propagation and conflict responses.
- `packages/coding-agent/test/webui-run-mode.test.ts` checks version conflicts and terminal handshake directories.
- `packages/webui/test/attachments.test.ts` covers omitted cells, explicit blank cells, multi-letter columns, and truncation.
- `packages/agent/test/agent-loop.test.ts` checks that a void or empty hook result clears route headers while retaining configured headers.
