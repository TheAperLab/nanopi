# Agent Note: SKILL.md reads leave no exploring row

Status: implemented
Archived: 2026-12-01

Ref: shinytale/agent/nanopi#931

## Problem

pi-ui folds `read`, `ls`, and search calls into one "Exploring" group:
`installExploringBlock` ([subagent-widget.ts](../../../packages/coding-agent/src/modules/pi-ui/src/subagent-widget.ts))
emits one `pi-ui-exploring` history row per successful call, and
`exploreCallFor` names a `read` row after the path. Loading a skill is a
`read` of `SKILL.md`, so the transcript gained a `Read …/SKILL.md` row even
though the skill body was already shown as a `read skill <name>` row when it
was invoked. The duplicate looked like leftover exploration work and could not
be suppressed through the existing tool-row `hide()` path, because that path
only hides the `ToolExecutionComponent` row, not the history row this module
appends on `tool_result`.

## Decision

`installExploringBlock` skips a `read` result whose `path`/`file_path` ends in
`SKILL.md` (case-insensitive, `/` or `\` separator). The check lives at the
history-row producer: the call still executes normally, and other exploration
rows are unchanged. A failed skill read still gets a row, because errors are
filtered before the path check and need to remain visible.

## Alternatives considered

- **Hide the `read` call row with `context.hide()` in the tool renderer.**
  Rejected: that only folds the `ToolExecutionComponent` row. The exploring
  history row is emitted from a `tool_result` handler, so it would still land
  in the transcript.
- **Drop every skill-related row, including `/skill:<name>` invocations.**
  Rejected: the invocation row is how the user sees which skill was loaded;
  only the redundant file read should disappear.
- **Match any path containing a `skills` directory.** Rejected: a skill may
  direct the model to read other files in its directory, and those reads are
  legitimate exploration. The file name is the exact signal.

## Consequences

- Skill loads leave one visible row (`read skill <name>` on invocation) instead
  of two. Ordinary reads of `SKILL.md` for inspection also leave no exploring
  row; this is intentional, since the result is still in the tool result and
  no exploration work is hidden from the model.
- `packages/coding-agent/test/pi-ui-exploring-group.test.ts` pins the path
  spellings (`path` and `file_path`, POSIX and Windows separators) that the
  filter recognises.
