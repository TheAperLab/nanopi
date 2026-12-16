# Agent Note: WebUI new chats keep other tabs running

Status: implemented

Related: [first-turn lookup](./2026-12-01-webui-first-turn-on-new-session.md),
[session restore](./2026-12-01-webui-session-restore-thinking-and-running.md), and
[one conversation per tab](../architecture/2026-11-13-webui-is-one-conversation-not-a-chat-hub.md).

## Problem

A tab's first send calls `POST /sessions` before `POST /chat`. The create
request replaced the launch runtime and called its teardown, so a second tab
starting a chat aborted the first tab even though `/chat` locks each session
separately. The short share link also used the first eight characters of a
UUIDv7, which are often identical for sessions just created. Opening the wrong
session defeats isolation even if the runtimes are separate.

| Browser action | Visible failure |
| --- | --- |
| Open another tab on a running chat | The follow stream arrives while the transcript stays behind a loading placeholder. |
| Rename a saved chat | The menu offers Rename but the daemon refuses every target except its launch session. |

## Decision

`POST /sessions` reserves a lightweight `SessionManager`. It neither starts a
runtime nor writes a transcript. The first `/chat` echoes the full ID and
opens it in the existing runtime pool. The pool uses IDs instead of file paths
so chat and stop lookup do not need the first write. A `/chat` without a
session ID still addresses the launch runtime. Same-workspace runtimes share
the settings manager, so the browser's model and effort updates reach
the pooled chats without rebinding their runtime services.

Ordinary and queued `/chat` requests reserve the canonical session ID before
awaiting model settings. A stop during setup records the cancellation and
lets that setup release its own claim. This prevents another setup from
changing the same model while the cancelled request is still unwinding.

The server releases reloadable runtimes after 15 minutes of inactivity.
A saved transcript supplies the next runtime. While shutdown is in progress,
lookup waits for the old writer. Sessions remain in memory while a turn,
permission card, queued prompt, or pending subagent needs them. Custom
session locations, external modules, shell jobs, slash-command state, and
session-wide permission decisions also keep their runtime resident.

The browser writes full IDs to the URL. Saved transcript lookup accepts a
prefix only when it identifies one record. The loading flag covers the
initial transcript request, not the SSE follow or settlement refresh. A tab
that switches away aborts its follow, not the owner's request.

Renames append the existing session-info entry through the live writer when
one is open. A cold transcript uses `SessionManager` without starting modules
or switching the daemon's session.

## Alternatives considered

- **Replace the launch runtime only when it's idle.** This could reuse the
  factory and avoid a draft pool, but two tabs can reserve IDs before either
  sends. The second reservation would still displace the first, and the
  no-ID/default session would depend on which tab last clicked Send.
- **Write an empty file to reserve an ID.** A file makes the draft discoverable
  through the existing listing, but would leave empty sessions on disk after
  abandoned sends. The [first-turn lookup decision](./2026-12-01-webui-first-turn-on-new-session.md)
  keeps the first conversation entry as the persistence boundary.
- **Replay the whole running stream to restore the follower.** This would
  recover deltas sent before attachment, but requires buffering and
  de-duplicating persisted text. The failure here is the loading placeholder
  hiding events the tab already receives. The settled transcript remains the
  source for the complete reply.

## Consequences

Opening, following or creating a chat in another tab no longer replaces the
runtime that owns a turn. The daemon keeps up to 128 unused reservations;
older reservations can be displaced, and new ones disappear on restart.
There is no on-disk format change. An ambiguous legacy link no longer opens a
chat by guessing. A follower sees only new deltas until settlement, when it
reloads the full conversation.

The concurrency and rename invariants are exercised over HTTP in
`packages/coding-agent/test/webui-session-lock.test.ts`. The loading and
follow transitions are exercised in `packages/webui/test/chat-usage-refresh.test.ts`
with the attach and refresh requests deliberately held open.

The same HTTP tests hold model setup open while a second tab sends, then
check the lock owner and Stop. The pool test keeps a transcript live during
a turn and a pending job, then verifies the next turn reopens it. A cold
conversation can report unavailable usage for compacted history until its
runtime is restored, following the ordinary transcript-only read path.
