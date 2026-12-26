# Agent Note: Workspace clients preserve the context of each operation

Status: implemented

## Problem

The browser dropped the file version returned by the daemon, so saving an old draft could overwrite an external update. A pending save could also clear newer input or update the preview of a different file.

The terminal reader consumes its first message as a handshake. The browser sent a directory command as that message, which left a restored tab's shell using the daemon's directory.

Both attachment readers joined the existing cells of an XLSX row in sequence. When the worksheet omitted B2, C2 appeared under column B. A separate request lifecycle issue in the Agent SDK kept the previous route's headers when the hook returned no request update.

## Decision

- Browser saves send the version returned by the previous read or save. A conflict keeps the draft visible. React keys the pane by path, and a completed save clears the draft only if it still matches the submitted text. The browser uses the same versioned write as the [Visual Studio pane](2026-12-17-visual-studio-review.md).
- POSIX versioned writes stage the replacement with the original ownership, mode and ACL and refuse the save if the copy cannot be completed. The final version check also checks the original file's metadata change time. Windows continues to use File.Replace.
- A permission denial when creating the staging directory exposes a separate, explicit in-place save on every platform. POSIX also offers it when the final rename is denied. Windows reports File.Replace failures as save errors. The UI retains the draft after failure.
- On Linux, an atomic save compares the original SELinux label with the label on the new staging file. Some runners can read both labels but reject an explicit label copy. When the staging file already has the required label, the save copies ownership, mode and ACL, then verifies both labels again before renaming. A different staging label requires an explicit copy if the source has a label. If the final match cannot be confirmed, the browser keeps the draft and offers explicit in-place save.
- Before a Linux replacement, the shared attribute script copies the extended attributes visible to the saving account through Python 3's filesystem API and verifies the staged values. A failure leaves the original file in place. [SSH uploads](2026-12-24-ssh-workspace-review.md) use the same script on the remote host.
- A hard-linked file uses the same explicit in-place save. The mutation queue reserves both the path and the file's device and inode. The daemon checks the identity and version of the open descriptor after acquiring the reservation. Every hard-link name sees the new bytes.
- The browser and Visual Studio pass their project directory and selected session in the terminal handshake. The daemon resolves symlinks, checks the workspace boundary, and acknowledges the requested path together with the resolved one. Both clients wait for that acknowledgement. In the browser, a busy notice expires when the active command finishes. A legacy client that sends a failing directory command before its first shell command receives an error and is disconnected. Each command's launcher checks the identity of its own directory before starting an inheriting shell.
- XLSX readers keep the explicit column positions and defer generating separators until they encounter a nonblank row. The existing text limit applies to the resulting tabs and values. Cells without references use sequential positions.
- The Agent SDK builds each request's header overlay from that request's hook result. An empty result leaves the configured default headers in place. Provider attribution continues to be merged in [request preparation](2026-11-10-attribution-headers-merge-in-prepare-request.md).

## Alternatives considered

- Disable editing while a save is pending. This avoids concurrent edits but prevents typing during storage delays and still needs separate protection when switching files.
- Send an empty terminal handshake followed by a directory command. This fits the existing message parser. The command would run against the daemon's selected workspace and could silently fail for a restored tab in a different workspace.
- Check the directory pathname immediately before spawning the shell. This avoids a launcher process and still leaves a gap when the OS opens the shell's working directory. Validating the launcher's actual directory and inheriting it closes that gap.
- Automatically retry a denied replacement in place. This would preserve access to files in read-only directories while silently changing what happens if a save is interrupted. Presenting a separate save action makes that choice explicit.
- Ask GNU `cp` to preserve extended attributes while copying permissions. This avoids another process, but the system's `/etc/xattr.conf` can silently skip attributes such as `user.Beagle.*`.

## Consequences

The POSIX atomic path depends on a copy utility that can preserve the ACL. A concurrent external ACL change after the final metadata check and before rename can still be lost. The application's file queue only coordinates its own writers. An explicitly requested in-place save keeps the original ACL and needs file write access. An interrupted in-place write can leave partial content on disk, and the editor retains the full draft. Opening the terminal requires a daemon that acknowledges the requested directory. Shell launches use an extra Node process to check the directory. Empty columns in nonblank rows take space in the attachment budget and preserve alignment.

Linux atomic replacement needs a Python 3 process and access to the extended attributes. Kernel attributes hidden from the saving account are outside the verification.

## Verification

- `packages/webui/test/file-api.test.ts` checks version propagation, the responses that offer in-place save and explicit in-place requests.
- `packages/coding-agent/test/webui-file-save.test.ts` checks named ACL and binary extended attribute preservation, a staging file that already carries the original label, and failure before replacement when metadata cannot be copied or verified.
- `packages/coding-agent/test/file-mutation-queue.test.ts` and `packages/coding-agent/test/webui-run-mode.test.ts` check that writes through hard-link aliases share a queue and a stale save is rejected after waiting. The server tests also cover denied atomic saves, resolved terminal directories and rejection of commands queued after a failed directory change.
- `packages/webui/test/use-terminal.test.ts` checks pending commands, acknowledgement timeouts and when the busy notice clears.
- `packages/webui/test/attachments.test.ts` checks sparse columns, truncation and large groups of formatted blank rows. Run `dotnet run --project plugins/vs/tests/AttachmentReader.Tests.csproj` to check blank rows, alignment and the text limit for the linked Visual Studio reader.
- `packages/agent/test/agent-loop.test.ts` checks that a void or empty hook result clears route headers while retaining configured headers.
