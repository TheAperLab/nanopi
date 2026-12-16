# Agent Note: Approving an edit as a diff, and reporting the editor's open files

Status: implemented

Ref #1124

## Problem

The VS Code shell (`plugins/vsc`, #1105) opened the webui and added inline
completion, but the panel did nothing an editor shell is expected to do. Two
gaps, both visible the first time someone asked the model to change a file from
that panel:

- **A file change could not be reviewed.** Non-yolo sessions gate `edit`/`write`,
  and the permission card printed the call's raw arguments. For `edit` that is
  `{ path, edits: [{ oldText, newText }] }`, for `write` it is the entire new file
  body. Neither is a thing a person can approve with confidence, and approving
  without reading is how the gate stops being a gate.
- **The model could not see the editor.** The webui's prompt knows the `cwd` and
  whatever the user pasted; the files they have open, and which one is active, are
  state only the editor holds. The user had to describe what they were looking at.

## Decision

Two additions, both on the existing loopback daemon so the shell stays a thin
client of it and no editor code reaches the CLI.

**`edit`/`write` approval carries a diff.** `previewFileChange`
(`packages/coding-agent/src/core/tools/change-preview.ts`) reads the target file
from disk, runs the tool's own matcher (`applyEditsToNormalizedContent`) and
emits `generateUnifiedPatch` — no write. The webui server calls it when it builds
a `permission_request` (`permissionEvent`), and the event carries `change:
{ path, patch, additions, deletions, created, truncated }`. The card
(`packages/webui/src/components/permission-card.tsx`) renders that patch in place
of the arguments, colors `+`/`-`, and only says "Approve change" once a diff is
there. The file on disk is untouched until the user's answer arrives through
`POST /chat/permission`, because the gate has already blocked the call before the
card exists: the diff is the content of the gate, not a preview of something
already applied.

The preview is computed once per card and reused across renders: `pendingCards`
is on the `/chat/active` path, and a browser with a card up re-polls once a
second until it answers, so computing the diff there would `readFileSync` and
diff the target file on every poll of every tab. The gate holds the write while
the card is up, so the diff cannot change while the user reads it; the entry is
dropped when the card settles.

Each path is diffed the way its tool writes. `write` stores the body verbatim
(`write.ts` writes `content` as given), so its preview diffs the decoded file
against `record.content` with neither line-ending nor BOM normalization:
overwriting a CRLF file with the same lines in LF changes every line on disk, and
a normalized patch would show one changed line while the real write rewrites the
whole file. A BOM is a byte on disk like any other, so a rewrite that keeps it is
a no-op and one that drops it changes the first line.
`edit` keeps normalizing both sides, because `applyReplacementsToOriginal`
rewrites only the matched lines and leaves the rest of the file's endings alone.

A call whose `oldText` no longer matches, or whose arguments do not parse, gets
no `change` at all and the card falls back to the arguments; the tool itself is
where the matching error is reported, and a diff the matcher would refuse to
apply is worse than no diff. The same goes for a diff with no changed lines: a
`write` of the content already on disk diffs to the two file headers alone, and
an empty box labelled "Approve change" hides the arguments behind nothing to
review. Zero additions and deletions is treated as no preview on both paths. The preview
is cut at `MAX_PREVIEW_PATCH_CHARS` and says so; the count still reflects the shown part. Two bounds keep the preview from
stalling the daemon's single event loop, which it shares with SSE and the terminal
WebSocket:

- `MAX_PREVIEW_EDIT_DISTANCE` (1000 lines) is passed to the diff as
  `maxEditLength`. The character cut bounds the patch that comes back, not the
  work that produces it: Myers is O(ND), so a file whose every line differs
  measured 46 s at 1 MiB (1 s at 300 KiB) even though the patch is cut at 60 000
  characters. A real edit is a handful of lines, and 1000 changed lines is already
  far past the cut; giving up there costs ~90 ms worst case, measured across file
  sizes and change counts. `generateBoundedUnifiedPatch` in `edit-diff.ts` is the
  bounded form; the edit tool keeps the unbounded one, it has already written.
- `MAX_PREVIEW_FILE_BYTES` (256 KiB) short-circuits before the read. The read is
  cheap (~25 ms per MiB); the matcher is not, it costs about 4 ms per edit at
  256 KiB and 70 ms per edit at 1 MiB, because each `oldText` is searched over
  the whole file. The same cap applies to a `write` body, the other side of the
  same diff, which `statSync` cannot see. A file created from nothing still gets
  its preview at any size under the cap: an empty before-side costs nothing.

A card whose diff is skipped this way falls back to the arguments, like one whose
`oldText` no longer matches.

The card tells a file header from a content line by position, not by prefix: the
patch's first two lines are the `---`/`+++` headers, and a later `+++i;` (an
added `++i;`) or `--- note` (a removed `-- note`) is an ordinary addition or
deletion and keeps its color.

**The shell reports its open files.** `POST /ide/context` on the daemon stores a
snapshot in `ExtraBridge` (`packages/extra/src/ide-context.ts`), normalized,
capped at `MAX_IDE_CONTEXT_FILES` and cleared by an empty post. The extra
extension's `before_agent_start` handler renders it as its own `<ide_context>`
prompt section, next to the mode paragraph: the snapshot is the editor's state,
not the session's, so it rides the same channel a mode paragraph does. The VS
Code shell (`plugins/vsc/src/ide-context.ts`) collects the text editors of the
folder from `tabGroups`, active file first, and posts on tab/active-editor
changes debounced, plus once when a daemon comes up. Closing the last editor
posts `{ files: [] }` rather than nothing: the daemon holds the last snapshot
until a post replaces it, and an unreported empty list leaves the model reading
a file the user has closed. The shell's record of what it already posted is
keyed by the daemon's launch URL as well as the snapshot, because a panel closed
and reopened in the same folder gets a new child with an empty bridge.

The shell only posts to a daemon that is already running (`WorkspaceServers.peek`):
reporting context must not spawn a CLI child for a window whose user never opened
the panel or completed.

## Alternatives considered

- **Put the diff in the browser (a client-side diff of the arguments).** Rejected:
  the arguments of `edit` are exact-text replacements, not the file's content;
  computing a real patch client-side means either shipping the file to the
  browser (it already can read it over `/fs/read`) or duplicating the matcher the
  tool uses. The daemon has the matcher, the file and the `cwd` already.
- **Apply-then-review (write the change, show the diff, offer revert).**
  Rejected: it is the opposite of what the gate is for. In non-yolo mode the write
  must wait for approval, so the diff has to describe a change that has not
  happened.
- **Push live editor state (cursor, selection) to the CLI.** Deferred to issue
  #1125. The open-file snapshot is a per-turn input with a clear owner (the
  daemon); live state is a transport between an editor process and a CLI process
  and needs a discovery + auth story of its own (the qwen-code `~/.qwen/ide/*.lock`
  approach).
- **A `ide_context` message instead of a prompt section.** Rejected: the same
  snapshot is re-posted as the user switches tabs, and a custom message would
  grow the transcript per tab switch. A prompt section is diffed by
  `diffSystemPromptSections`, so the transcript keeps one changing section.
- **Visual Studio hosting the webui page in WebView2 (the current README).**
  Superseded by the direction in #1124: the VS shell draws a native C# UI
  (WPF/VisualStudio.Extensibility) and talks to the same daemon HTTP API, rather
  than reusing `packages/webui` or `plugins/vsc`. `plugins/vs/README.md` now says
  so; nothing there is implemented yet.

## Consequences

- The webui's permission card shows a diff for file changes in every frontend,
  including the browser, which is the same daemon event: the CLI's TUI dialog is
  unchanged.
- `/ide/context` is behind the same bearer token as every other route, so an
  embedded shell with the launch URL can post to it and nothing else needs to
  know the token.
- A build flavor without the extra module (`module/extra`) answers `/ide/context`
  with 404 and leaves the prompt without the section; the webui server's
  `extraBridge.available` check is the one place that decides this.
- The diff preview costs one file read per `edit`/`write` card, not per render.
  `pendingCards` runs on every `/chat/active` poll and a browser with a card on
  screen re-polls once a second, so the preview is computed when the prompt is
  emitted and kept until the card settles (answered, explained past, dismissed or
  cancelled). The file a gated call targets is not being written while the card
  is up, so the diff cannot change under the user.
- A card whose change is expensive to diff (past 1000 changed lines, or a side
  past 256 KiB) shows the raw arguments instead of a diff. Both bounds trade a diff
  nobody could read in full for a bounded pause on the event loop; the arguments
  are always still there.
- Live cursor/selection state pushed to a CLI session is discussed in #1125;
  the open-file list is what this version covers.
