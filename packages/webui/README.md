# @nanopi/webui

Next.js (static export) rewrite of the nanopi browser UI.

Visual language is a clean-room reimplementation of Memoh's documented design
system: flat high-contrast surfaces, 1px borders, no atomic shadows, a single
purple accent, and a 768px mobile shell with an h-11 top bar and sheet
navigation. No Memoh code is copied (its repository is AGPL-3.0).

## Develop

```bash
pnpm install
pnpm --filter @nanopi/webui run dev
```

The dev server needs the nanopi webui API. The client calls it on the origin the
page was loaded from, so proxy the endpoint prefixes in [Backend
contract](#backend-contract) to a running `nanopi webui`, or serve the exported
`dist/` from that daemon and skip the proxy.

## Build

```bash
pnpm --filter @nanopi/webui run build
```

`next build` writes the static export to `out/`, then `scripts/export-dist.mjs`
copies it to `dist/`. `packages/coding-agent` copies `dist/` into its own
`dist/webui` and `nanopi webui` serves it.

Static export means no Next server: the app is a client-rendered SPA. Do not add
route handlers, server actions, middleware, or `next/image` optimization without
changing the delivery model.

## Backend contract

The routes live in `packages/coding-agent/src/modes/webui/webui-server.ts`.
They require the bearer token from the launch URL except `/health` and the
static assets, which the SPA needs before it can read `?token=`.

Sessions are addressed flat for listing and nested for everything that needs a
project: `/sessions` lists all of them with a `project_hash` on each row, and
`/projects/:hash/sessions` filters. Both forms read the same files on disk, so
a client may use either.

- Project and model state: `GET /project`, `GET /projects`, `GET /models`,
  `POST /models/reasoning-effort`, `GET /config`, `POST /config/reload`,
  `GET /skills`
- Sessions: `GET /sessions`, `POST /sessions` (reserve an ID for the first
  `/chat`; no transcript until the first message), `GET /sessions/search`,
  `GET /sessions/resolve/:id` (full ID or an unambiguous saved prefix)
- One project's sessions: `GET /projects/:hash/sessions`,
  `GET /projects/:hash/sessions/:id`,
  `PATCH /projects/:hash/sessions/:id/rename`, `DELETE /projects/:hash/sessions/:id`
- Chat: `POST /chat` (SSE), `GET /chat/attach?session_id=:id` (follow SSE),
  `POST /chat/stop`, `POST /chat/stop-all`, `GET /chat/active` (`wait_s` turns
  it into a long poll), `POST /chat/permission`, `POST /chat/user-input`
- Run mode: `GET|POST /approval_mode`, `GET /mode/stream` (SSE)
- Workspace: `GET /fs/list`, `GET /fs/read`, `POST /fs/write`, `POST /fs/mkdir`,
  `POST /cd`, `GET /mcp/status`
- Provider accounts: `POST /provider-accounts`,
  `PATCH|DELETE /provider-accounts/:id`,
  `POST /provider-accounts/:id/models`,
  `PATCH|DELETE /provider-accounts/:id/models/:model`,
  `POST /providers/discover-models`
- OAuth login: `GET /extra/oauth/providers`, `POST /extra/oauth/login`,
  `GET /extra/oauth/status`, `POST /extra/oauth/prompt`,
  `POST /extra/oauth/cancel`, `POST /extra/oauth/logout`
- Extra module: `GET /extra/state`, `POST /extra/mode`,
  `GET|PUT /extra/settings`
- `GET /health`, `GET /` + static assets

`GET /chat/active` lists running turns across sessions. With a full `session_id`,
its snapshot also includes that session's pending `user_input` and `permission`
cards, any subagent jobs in its open runtime, and its latest `settled_turn_revision`
if a turn has finished. The browser reads this snapshot when opening a session
and polls it every second while subagents are still active between turns. The
revision also accompanies session detail and the SSE `done` and `stopped` events.
This lets an idle tab refresh the transcript when a turn finishes between polls.
SSE sends the same cards and jobs during a turn and replays them on `/chat/attach`.
Both answer endpoints require the card's `session_id` and `request_id`;
permission answers use the card's request ID, not `call_id`.

`POST /chat/permission` also takes an optional `content` string, for a client
that shows the pending change in a diff view and lets the user correct it before
approving. `POST /chat/permission/content` takes the same text without answering
a prompt — `{ session_id, call_id, content }` — for a call the gate lets through
on its own (the tool was allowed for the session, or the model judged the class),
which has no card and so no prompt answer to carry the correction. Either route
stores the text under the call's id, and the tool call handler substitutes it
into the arguments before the tool runs: `write` takes the text verbatim, `edit`
becomes one replacement whose `oldText` is the whole current file, so the write
keeps going through the tool's own path. An empty string is a text, not an absent field: accepting an
empty right-hand side writes an empty file. A tool other than `write` or
`edit`, an `edit` whose file is empty on disk, or an accepted text over
1,000,000 characters refuses the accepted text rather than running the model's
version.

Both routes also take an optional `shown` string: the left side of the diff the
user was looking at. The accepted text is applied only if the file on disk still
holds that text — the model writing the same file again in the same turn, or
another process editing it, would otherwise be overwritten with no sign. When the
file has moved, the call is refused with the reason. A refusal decision carries
`content` too: the call stays refused, but the text the user fixed is filed
under its id instead of being dropped. The text is read once and dropped, so a
second read finds nothing.

The sidebar terminal is the one route outside that list: it upgrades to a
WebSocket at `/terminal`, speaks one JSON frame per message, and the token
arrives as a `?token=` query parameter or a `sec-websocket-protocol` entry
because a browser cannot set an `Authorization` header on an upgrade. It runs a
scratch shell in the session's working directory; nothing there reaches the
transcript.

`/live` is not part of this client and no longer exists on the backend: the
`?sync=1` transport has no caller here, so `/live`, `/live/mcp/trust`,
`/tunnel/status`, `/fs/search` and `/model-profiles` were deleted rather than
answered with stubs (#595). `GET /mcp/status` lists the current workspace's
`mcp-lite` configuration without connecting to servers. When
`available: false`, `unavailable_reason` is `not_built` for builds without the
module or `not_loaded` when the workspace runtime skipped it. `POST /cd` moves the
runtime's sessions to another directory inside the workspace and returns the
directory it opened.

Two routes answer without doing work, and both say so in the body rather than
by failing: `POST /command` reports that slash commands stay in the CLI, and
`POST /fs/open` reports that the host cannot focus an external editor so the
caller should use the inline viewer.

## Shape

This is one user's session in a browser, not a multi-agent IM. The distinction
is deliberate and worth stating, because the missing half reads as unfinished
work otherwise:

- One conversation on screen. The SPA shows one session at a time; the server
  does run turns on several sessions at once (the lock is per session, and
  `/chat` takes a `session_id` per request), and `/chat/active` lets a second tab
  see who holds a turn. What is missing is the group layer: no room, no
  membership, no `@`-routing, no budget split.
- One owning SSE request per turn. A second tab can follow an existing turn's
  subsequent events without owning or stopping it. The `?sync=1` WebSocket
  transport was removed with its last caller (#595); `/terminal` is a shell,
  not a second chat channel.
- Chat plus a read-only file viewer and a scratch terminal. There is no editor
  workbench, and `plan-card` displays a plan the agent wrote through `todo`; it
  is not a task graph with dependencies.
- No personae. The model is picked per session; the agent's instructions come
  from `AGENTS.md` and the resource loader, not from declarative bot files.

Adding any of that changes the shape, so it needs a decision rather than a
patch. [Issue #704](https://cnb.cool/shinytale/nanopi/-/issues/704) holds the
comparison against pigo's `serve` that this section summarizes.

## Browser targets

Next.js 16 and Tailwind CSS 4 require Chrome 111+ / Safari 16.4+. The old
Preact webui's Chrome 99 target is not carried over.
