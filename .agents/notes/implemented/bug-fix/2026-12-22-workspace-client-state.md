# Agent Note: Workspace clients preserve the context of each operation

Status: implemented

## Problem

The browser dropped the file version returned by the daemon, so saving an old draft could overwrite an external update. A pending save could also clear newer input or update the preview of a different file.

The terminal reader consumes its first message as a handshake. The browser sent a directory command as that message, which left a restored tab's shell using the daemon's directory.

Both attachment readers joined the existing cells of an XLSX row in sequence. When the worksheet omitted B2, C2 appeared under column B. A separate request lifecycle issue in the Agent SDK kept the previous route's headers when the hook returned no request update.

## Decision

- Browser saves send the version returned by the previous read or save. A conflict keeps the draft visible. React keys the pane by path, and a completed save clears the draft only if it still matches the submitted text. The browser uses the same versioned write as the [Visual Studio pane](2026-12-17-visual-studio-review.md).
- POSIX versioned writes stage the replacement with the original ownership, mode and ACL and refuse the save if the copy cannot be completed. The final version check also checks the original file's metadata change time. Windows continues to use File.Replace.
- The browser's terminal handshake names its working directory and any selected session. The daemon resolves symlinks, checks that the resolved directory is within the launch or session workspace, and acknowledges the requested path together with the resolved one. The browser holds one pending command until this acknowledgement and leaves further input in the editor. A session-only handshake used by the [Visual Studio terminal](2026-12-19-vs-terminal-reconnect-workspace.md) still uses that session's directory. Each command's launcher checks the identity of its own directory before starting an inheriting shell.
- XLSX readers keep the explicit column positions and defer generating separators until they encounter a nonblank row. The existing text limit applies to the resulting tabs and values. Cells without references use sequential positions.
- The Agent SDK builds each request's header overlay from that request's hook result. An empty result leaves the configured default headers in place. Provider attribution continues to be merged in [request preparation](2026-11-10-attribution-headers-merge-in-prepare-request.md).

## Alternatives considered

- Disable editing while a save is pending. This avoids concurrent edits but prevents typing during storage delays and still needs separate protection when switching files.
- Send an empty terminal handshake followed by a directory command. This fits the existing message parser. The command would run against the daemon's selected workspace and could silently fail for a restored tab in a different workspace.
- Check the directory pathname immediately before spawning the shell. This avoids a launcher process and still leaves a gap when the OS opens the shell's working directory. Validating the launcher's actual directory and inheriting it closes that gap.
- Write into the original POSIX inode. This keeps all its permissions and allows readers to observe a partially written file if the operation fails. Staging the permissions with the bytes keeps atomic publication.

## Consequences

Ordinary saves use the daemon's version check. A rejected save leaves the editor available to copy or further edit the draft. On POSIX, saving depends on a system copy utility that can preserve the ACL. Opening the browser terminal requires a daemon that acknowledges its requested directory. Shell launches use an extra Node process to check the directory. Empty columns in nonblank rows take space in the attachment budget and preserve alignment.

## Verification

- `packages/webui/test/file-api.test.ts` checks version propagation and conflict responses.
- `packages/coding-agent/test/webui-file-save.test.ts` checks named ACL preservation and failure before replacement when permissions cannot be copied.
- `packages/coding-agent/test/webui-run-mode.test.ts` checks version conflicts, resolved terminal directories and refusal to launch after a directory changes.
- `packages/webui/test/use-terminal.test.ts` checks pending commands, explicit directory acknowledgement and timeouts.
- `packages/webui/test/attachments.test.ts` checks sparse columns, truncation and large groups of formatted blank rows. Run `dotnet run --project plugins/vs/tests/AttachmentReader.Tests.csproj` to check blank rows, alignment and the text limit for the linked Visual Studio reader.
- `packages/agent/test/agent-loop.test.ts` checks that a void or empty hook result clears route headers while retaining configured headers.
