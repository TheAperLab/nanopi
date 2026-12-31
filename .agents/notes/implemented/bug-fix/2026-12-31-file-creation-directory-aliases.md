# Agent Note: Serializing creation through directory aliases

Status: implemented

## Problem

With `alias` pointing to `dir`, concurrent writes to `dir/new/file` and `alias/new/file` could both start before either created the file. Both full paths failed realpath and neither had a file identity to lock.

## Decision

The local mutation queue resolves the nearest existing ancestor during registration and appends the missing suffix. Existing files still use the identity reservation for hard links.

## Alternatives considered

Resolving only the immediate parent works for one missing component but fails when write creates several directories. A directory lock would cover both names at the cost of serializing independent sibling files.

## Consequences

Each missing component adds a filesystem lookup during registration. The queue orders local operations within this process. External changes to symlinks remain outside its control.

## Testing

`packages/coding-agent/test/file-mutation-queue.test.ts` holds the first reservation while a second caller uses an alias with two missing components.
