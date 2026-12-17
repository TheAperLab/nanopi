# Agent Note: Approving an edit as a diff, and reporting the editor's open files

Status: implemented

The approval and context behavior described here is updated by
[VS Code approval snapshots and workspace lifetimes](../bug-fix/2026-12-16-vsc-approval-and-lifecycle.md).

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

**The session pulls its editor's open files from the shell that started it.**
The direction was settled in #1125: the shell owns a loopback listener and puts
its URL in `NANOPI_IDE_ENDPOINT` (`http://127.0.0.1:<port>/?token=<uuid>`,
`plugins/vsc/src/ide-channel.ts`). The listener answers `GET /ide/context` from
`tabGroups`, active file first (`plugins/vsc/src/ide-context.ts`), computed per
request. The extra extension's `before_agent_start` handler pulls it once and
renders it as its own `<ide_context>` prompt section, next to the mode
paragraph: the snapshot is the editor's state, not the session's, so it rides
the same channel a mode paragraph does, and a pull that finds nothing drops the
section.

Nothing is stored between turns: no snapshot in `ExtraBridge`, no expiry, no
heartbeat, and no "all tabs closed" report to keep in sync — the next read
simply sees the new state. There is no lock directory to clean up after a crash.
A session the editor did not start (print mode, a subagent) has no endpoint and
therefore no editor state.

**What #1132 changed about this** (see
[2026-12-16-vsc-editor-shell-parity.md](2026-12-16-vsc-editor-shell-parity.md)):
the token is per folder and window rather than per child, and its URL also goes
into the folder's integrated terminals, so a `nanopi` typed there has the same
editor state; the listener gained `GET /ide/context/events`, an SSE stream that
pushes the snapshot on tab, caret and selection changes, which the extra
extension follows after the first run's pull; and the snapshot carries the caret
and the selected text of the active editor.

Because the URL carries the token, it is a capability and does not travel: the
CLI drops `NANOPI_IDE_ENDPOINT` — and the `NANOPI_SESSION_*` / `NANOPI_MODEL`
family, which an inherited copy would turn into a false claim about the parent's
session — from the environment of the processes the session spawns for the
model. `withoutSessionEnv` (`packages/coding-agent/src/utils/child-process.ts`)
is the one list, applied in `getShellEnv()` (so a `bash` command and the `!`
path share it), the subagent's two spawns and its worktree `pnpm run check`,
`bash_bg`, `pi.exec`, a config `!command`, the `grep` and `find` ripgrep/fd
children, the MCP and LSP clients, the RPC client and the webui terminal. The
helper processes a session spawns for its own bookkeeping (git, fd/rg probes)
are not on that list. A subagent therefore has no editor state of its own and
cannot see the parent window's, and no shell command of the model's carries the
token.

**The pending change opens in the editor's own diff view.** The card has an
`在编辑器中查看` button when the panel is embedded. It posts
`nanopi:open-diff` out of the webui's iframe; the panel document's bridge
(`plugins/vsc/src/panel-html.ts`) checks the message's origin against the exact
webui origin and forwards it to the extension host. That fetches both sides from
`GET /chat/permission/change` (the card's `change.patch` is cut at 60 000
characters, and a diff editor wants both texts) and runs `vscode.diff` on two
`nanopi-change:` documents served by a `TextDocumentContentProvider`
(`plugins/vsc/src/change-diff.ts`). Left is the text on disk, right is what the
call would leave behind; nothing is written, and the gate keeps holding the
change. The tab is `TabInputTextDiff`, which `editorSnapshot` skips: the diff
being reviewed is not a file the user has open.

The layout is the editor's own call, not ours: `diffEditor.renderSideBySide`
with `useInlineViewWhenSpaceIsLimited` and
`renderSideBySideInlineBreakpoint` (both on by default, breakpoint 900 px) pick
two columns when the column is wide enough and the inline view when it is not.
`vscode.diff` takes only `TextDocumentShowOptions`, so there is no per-call
override to write; overriding the user's `diffEditor` settings instead would be
the shell picking a layout the user already configured.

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
- **Push editor state to the CLI (the first version of this).** Rejected in
  #1125: a snapshot stored in the daemon has to be cleared on every "the editor
  is gone" case, and the shell had to keep a report record keyed by daemon URL
  to avoid re-posting. Pulling from a listener the shell owns has none of that:
  no store, no expiry, no discovery (the qwen-code `~/.qwen/ide/*.lock` approach
  was the alternative, and it needs a lock directory to clean up after a crash).
  Cursor and selection state arrived in #1132 as fields of the same snapshot.
- **Override `diffEditor.renderSideBySide` to force two columns.** Rejected: the
  user's `diffEditor` settings already decide when a column is too narrow
  (`useInlineViewWhenSpaceIsLimited`), and `vscode.diff` has no per-call option
  to override them anyway. Width decides: wide columns get two columns, narrow
  ones the inline view.
- **Render the diff inside the webview panel.** Rejected: the webview has no API
  to embed a native diff editor, and the proposed `ChatResponseMultiDiffPart` is
  proposed-only and renders in VS Code's own Chat view, not in our iframe. The
  diff belongs to the editor beside the panel.
- **A `ide_context` message instead of a prompt section.** Rejected: the same
  snapshot is re-posted as the user switches tabs, and a custom message would
  grow the transcript per tab switch. A prompt section is diffed by
  `diffSystemPromptSections`, so the transcript keeps one changing section.
- **Visual Studio hosting the webui page in WebView2 (the current README).**
  Superseded by the direction in #1124: the VS shell draws a native C# UI
  (WPF/VisualStudio.Extensibility) and talks to the same daemon HTTP API, rather
  than reusing `packages/webui` or `plugins/vsc`. See [Native NanoPi chat in
  Visual Studio](2026-12-17-visual-studio-native-chat.md).

## Consequences

- The webui's permission card shows a diff for file changes in every frontend,
  including the browser, which is the same daemon event: the CLI's TUI dialog is
  unchanged.
- `/ide/context` is served by the shell's own loopback listener, not by the
  daemon: the token is created per child and checked against the whole query
  string, so an unauthenticated request learns nothing (not even which routes
  exist), and a prefix of a valid token is refused. Only
  `http://127.0.0.1:<port>/?token=<uuid>` is accepted as an endpoint; anything
  else would send editor state off the machine.
- `GET /chat/permission/change` is behind the same bearer token as every other
  route and only answers for a card that is still pending: an answered or
  dismissed card is a 404, and a call with no change to show is one too.
- A card whose diff was skipped (no match, too large, too many changed lines)
  falls back to the arguments and the button is absent, because there is no
  second side to fetch.
- A build flavor without the extra module (`module/extra`) has no
  `before_agent_start` handler, so the prompt has no section and the env var
  goes unread.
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
- Live cursor and selection state was not covered here; #1132 added it as fields
  of the same snapshot, plus the push stream that makes a running session see it
  without pulling.

## Verification

- `plugins/vsc/test/ide-channel.test.ts` — a fresh token and port per channel,
  the snapshot computed per request, no answer without the token or with a
  prefix of it, a throwing provider is a 500, closing stops the listener, and
  the env var name is `NANOPI_IDE_ENDPOINT`.
- `packages/extra/test/ide-context.test.ts` — the normalization and the prompt
  section, plus the endpoint check (loopback only, token required), a session
  with no endpoint pulling nothing, and the pull's failure shapes.
- `packages/coding-agent/test/webui-ide-context.test.ts` — a real loopback
  channel with a real session: the files reach the prompt, an empty list drops
  the section on the next turn without any report, a session with no channel has
  no section, and `GET /chat/permission/change` serves both sides while a card is
  pending and 404s once it is answered.
- `packages/coding-agent/test/suite/regressions/ide-endpoint-child-env.test.ts` —
  `withoutSessionEnv` drops the editor endpoint and the session metadata out of
  the child environment, a `bash` command sees no inherited copy (exposed session
  env or not), a subagent's child process runs with `NANOPI_IDE_ENDPOINT` unset
  even when the parent has it, and the `grep`/`find` ripgrep and fd children, a
  config `!command` and the subagent worktree's `pnpm run check` see no copy
  either.
- `packages/coding-agent/test/change-preview.test.ts` — `fileChangeText` hands
  over both sides in full, a creation has an empty before side, and a no-op or a
  non-matching edit has none.
- `plugins/vsc/test/change-diff.test.ts` — the two documents are keyed by the
  request id, the tab is named after the file, the daemon request carries the
  session token, and a card that is gone comes back as undefined.
- `plugins/vsc/test/panel-html.test.ts` — the panel document's only script is the
  nonce-gated bridge, it checks the origin, it carries no token, and the launch
  URL's own `<script>` stays escaped.
