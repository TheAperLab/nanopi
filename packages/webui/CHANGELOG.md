# Changelog

## [Unreleased]

### Fixed

- The model picker stays within the browser window, with a full-window backdrop and a scrollable model list.
- Keep keyboard focus in the model picker and return it to its trigger on close.
- Keep the terminal input intact when pressing Arrow Down at a fresh prompt.
- Preserve CRLF line endings when editing a CRLF file in the browser.
- Offer in-place save when a Linux host without Python 3 cannot save atomically.
- Bring pending approvals and questions to the top of the chat dock in short panels.
- Read uncompressed PDF text, preserve DOCX line breaks and keep complete Unicode characters when clipping attachments.

## [20261226]

### Added

- The permission card for an `edit`/`write` call shows the unified patch the call would make, with additions/deletions and a created-file marker, so the change is approved as a diff ([#1124](https://cnb.cool/shinytale/agent/nanopi/-/issues/1124))
- The change block offers `在编辑器中查看` when the page is hosted in an editor's webview, so the pending change opens in that editor's own diff view ([#1125](https://cnb.cool/shinytale/agent/nanopi/-/issues/1125))
- The editor-hosted composer can attach code selections, inline comments, and terminal output. Context stays with its draft until the message is accepted.

### Changed

- Editor-hosted features ship in the `plugin` build flavor, which is bundled with the editor extensions.

### Fixed

- Terminal startup failures appear beside the command and clear its running state.
- Attachment reads finish in the draft that started them when the user switches chats ([#85](https://github.com/TheAperLab/nanopi/pull/85) by [@NikoSnowCat](https://github.com/NikoSnowCat)).
- File saves check the version originally read and keep drafts on conflicts. An explicit in-place save is available for hard-linked files and when the daemon reports that an atomic replacement is unavailable ([#87](https://github.com/TheAperLab/nanopi/pull/87) by [@dabao1955](https://github.com/dabao1955)).
- Scratch terminals confirm the workspace directory before running queued commands and clear their busy notice when the active command ends ([#87](https://github.com/TheAperLab/nanopi/pull/87) by [@dabao1955](https://github.com/dabao1955)).
- XLSX attachments keep cells in their original columns when a row has gaps and skip blank formatted rows ([#87](https://github.com/TheAperLab/nanopi/pull/87) by [@dabao1955](https://github.com/dabao1955)).

## [20261212]

### Added

- A live card above the composer shows subagent status and recent activity. Delivered reports appear in the transcript and stay visible after reload ([#978](https://cnb.cool/shinytale/agent/nanopi/-/issues/978))

### Changed

- The usage summary below the composer puts clickable used/window context before cumulative tokens, cache rate and cost; its breakdown opens above the line without moving the todo card ([#939](https://cnb.cool/shinytale/agent/nanopi/-/issues/939))
- The chat stream sends context and usage totals after each turn without downloading the full session again ([#74](https://github.com/TheAperLab/nanopi/pull/74) by [@NikoSnowCat](https://github.com/NikoSnowCat))
- The model sheet splits models into `订阅模型` and `自定义模型`, each collapsible, so models added in `models.json` are no longer mixed with the subscription catalog (issue [#926](https://cnb.cool/shinytale/agent/nanopi/-/issues/926))
- Updated `lucide-react` to `1.84.0` ([#65](https://github.com/TheAperLab/nanopi/pull/65) by [@renovate[bot]](https://github.com/apps/renovate))
- Updated the Markdown renderer (`marked`) to `18.4.0` ([#68](https://github.com/TheAperLab/nanopi/pull/68) by [@renovate[bot]](https://github.com/apps/renovate))
- Updated `tailwind-merge` to `3.7.2` ([#70](https://github.com/TheAperLab/nanopi/pull/70) by [@renovate[bot]](https://github.com/apps/renovate))
- The plan card above the composer disappears once no steps remain pending or in progress. Unfinished plans stay visible between replies.

### Fixed

- The browser permission prompt covers subagent calls and LSP edits that apply changes when approval is required. Read-only LSP previews do not prompt ([#965](https://cnb.cool/shinytale/agent/nanopi/-/issues/965))
- Context usage refreshes after a reply without reloading the page; historical sessions also report an estimate when their recorded model is available
- Opening an existing session shows its thinking blocks again. A tab that opens a running session shows the history and displays new text as it arrives (issue [#938](https://cnb.cool/shinytale/agent/nanopi/-/issues/938)).
- Starting a chat in another tab no longer stops the session that was already replying. Session links use full IDs to distinguish chats created moments apart.
- Saved sessions can be renamed without resuming them. Selecting a skill inserts its `/skill:name` command, and the code block copy button shows its translated label.
- Refreshing between parent turns restores subagent progress while the session runtime stays open. Delivered reports remain in the transcript after idle cleanup. The progress card can be collapsed while jobs run, counts successful jobs, and scrolls within the mobile viewport ([#978](https://cnb.cool/shinytale/agent/nanopi/-/issues/978)).
- A tab refreshes its transcript after a background turn finishes, even if the turn starts and ends between polls. Live tool updates and subagent reports appear in the correct session ([#978](https://cnb.cool/shinytale/agent/nanopi/-/issues/978))
- The MCP settings panel refreshes for the selected workspace and reflects whether that workspace loaded MCP.
- Questions and permission cards stay with the chat that opened them, including across tabs and after reopening a pending turn.
- Concurrent changes to provider accounts preserve updates from each request.

## [20261128]

## [20261114]

### Added

- A chat shows what it cost: a meta row under each reply (context sent, output, cache hit rate, cost) and a composer dock with the session totals. Totals are summed over the branch the session file ends on, so a fork or a retry does not charge a span twice, and a compacted branch says the number is unavailable instead of reporting a doubled sum (issue [#596](https://cnb.cool/shinytale/nanopi/-/issues/596))
- Adding a provider account has an account id field: without one the second account of the same protocol always collided with the first. The preset also writes the api id the runtime registers instead of the listing protocol (issue [#609](https://cnb.cool/shinytale/nanopi/-/issues/609))
- The Moonshot preset finds the host that answers for the key: "fetch models from the endpoint" probes both Moonshot hosts and writes the one that listed models back into the base URL (issue [#598](https://cnb.cool/shinytale/nanopi/-/issues/598))

### Fixed

- Tabs run turns in parallel: the server held one process-wide turn flag, so a turn in one tab was refused while another tab was busy, and "stop" aborted whatever was running. The sidebar marks running sessions and offers "stop all", and a 409 names the other run instead of dropping the prompt (issue [#601](https://cnb.cool/shinytale/nanopi/-/issues/601))
- A questionnaire raised by a background turn reaches the page: the request is listed by `/chat/active` beside the turns, so a reloaded tab renders the card too instead of waiting for a stream it never had (issue [#609](https://cnb.cool/shinytale/nanopi/-/issues/609))

## [20261107]

### Fixed

- The mobile shell has 44px touch targets throughout: the sidebar's secondary actions and the model picker were smaller than a fingertip, and the hover styling that only makes sense with a pointer no longer sticks to the last tapped row. The composer also keeps its place when the soft keyboard opens instead of scrolling the conversation out from under the input
- Opening a file or the terminal on a phone has a way back to the conversation: the mobile bar carries a back arrow to the chat, the drawer moved to its end, the terminal gained the close button the desktop layout already had, and selecting or creating a session closes the panel
