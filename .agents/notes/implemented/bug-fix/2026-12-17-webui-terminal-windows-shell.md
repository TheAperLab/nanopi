# Agent Note: The Web UI scratch terminal can start on Windows

Status: implemented

## Problem

Opening the WPF terminal uses the same WebSocket route as the browser. On a
Windows Visual Studio host without a SHELL environment variable, the upgrade
worked and the first command tried to start /bin/sh. This path did not exist,
so even a command that only prints text failed.

## Decision

The daemon resolves the existing PowerShell configuration when SHELL is empty
on Windows. It uses the provided shell or the existing POSIX fallback on
other hosts. The WebSocket emits an error frame if it cannot initialize a
shell, and each client clears the outstanding command when that frame
arrives. Directory changes reuse the already-resolved shell.
The PowerShell fallback sets console output to UTF-8 with the same prefix as
the PowerShell tool. The terminal decodes each pipe incrementally so a
character can span multiple chunks.

## Alternatives considered

- Launch a Windows shell from the WPF client. This would make the pane work but
  would split shell output, exit codes, cancellation, and platform defaults
  from the browser.
- Require Git Bash in every Visual Studio installation. The Windows shell
  helper already finds the installed PowerShell without extra setup.

## Consequences

The Web UI and WPF scratch terminal share the same shell and command lifecycle.
A Windows user without SHELL gets PowerShell command syntax. The dedicated
interactive NanoPi terminal still carries its editor context independently.

## Verification

- packages/coding-agent/test/webui-terminal-tree.test.ts covers the Windows
  shell selection and encoding prefix with a simulated Windows branch. It
  checks that cancelling the POSIX shell reaps its child.
