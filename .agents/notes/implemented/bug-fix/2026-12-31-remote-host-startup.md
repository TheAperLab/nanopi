# Agent Note: SSH workspace startup

Status: implemented

## Problem

The CLI rejected `--provider remote-host` before attempting SSH. A relative `--cwd project` could also trigger a remote shell's CDPATH lookup, adding a second directory to the output or selecting the wrong project. Cancellation during the last connection step could still start the interactive session.

## Decision

Both provider names enter the [SSH workspace](../feature/2026-12-24-ssh-remote-host.md) path. Anchor relative directories at the login directory and let the remote shell resolve physical paths. Check cancellation inside the connection cleanup block before starting the UI.

## Alternatives considered

Renaming the provider outright would invalidate existing resume commands. Clearing CDPATH alone still lets the shell interpret a directory named `-` as the previous directory.

## Consequences

Resume commands using `local` continue to work. An empty directory argument fails before SSH starts. packages/coding-agent/test/cloud-command.test.ts covers routing and cancellation. packages/coding-agent/test/remote-host.test.ts checks workspace identity with a competing CDPATH entry.
