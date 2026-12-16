# Agent Note: VS Code approval snapshots and workspace lifetimes

Status: implemented

Updates [change approval](../feature/2026-12-16-vsc-change-approval-and-ide-context.md),
[editor shell parity](../feature/2026-12-16-vsc-editor-shell-parity.md), and
[inline completion](../feature/2026-12-15-inline-completion.md).

## Problem

Two approvals in a parallel tool batch can both show the old contents of a
file. A check in the permission handler also sees the old contents twice.
After that check, both calls acquire the mutation queue in turn and the second
write can overwrite a version the user never saw. The editor also used a
read-only virtual document for the draft. Changing the active editor's
read-only setting affected the wrong tab when the diff opened beside the Web UI.

The editor's loopback context endpoint reaches integrated terminals. Those
processes keep their inherited address after a Web UI panel closes. Tying the
listener to a child process breaks their context, and using an unbounded event
queue holds old selections in memory for slow subscribers.

## Decision

At card creation, the daemon captures regular UTF-8 files within the preview
limits. Both card renderers use the same snapshot. The snapshot carries a
resolved tool path, a byte digest, and a distinct absent-file value. The
permission bridge associates it with the validated argument object. `edit` and
`write` check it under their existing mutation queue before writing. An approval
with an edited draft supplies the whole output to the file tool, including the
final line ending. The ordinary file tools still own writing and read tracking.
The tool wrapper associates revision support with the execute function. A
same-name replacement that accepts ordinary arguments cannot run after the
user approves a revised draft unless its executor consumes that approval.

The extension uses a read-only snapshot and a writable draft in an in-memory
file system. Each diff has its own URI and holds the server instance that
issued it. It uses the editor's first loaded text as the baseline for detecting
corrections. Both virtual files carry a UTF-8 BOM so VS Code opens and saves
them as UTF-8 under a different `files.encoding` setting. A revision restores
the proposed file's original BOM state. A failed answer can be retried.
Rejected corrections open as an untitled draft, and pending commands expire
when the card settles. The document provider keeps texts while their tabs are open.

The daemon includes `X-NanoPi-Snapshot-Approval: 1` on the change endpoint.
VS Code enables approval commands only after a preview carries that header.
It treats a HEAD 404 as settled only when the response carries the same
header. A CLI without the header can still provide an editable preview.

The folder owns its IDE listener. A subscriber that cannot keep up receives
only the latest queued snapshot after its socket drains. The CLI drops context
after five seconds disconnected. A Web UI child returns a ready address after
its complete banner line, and the registry drops an exited child. The sidebar
acquires ownership before the editor panel releases it. Panels persist their
folder URI, and failure pages can retry without rendering a launch URL.

The daemon declines completions in offline mode and binds the provider request
to the life of the editor connection. The duplicate-line trim requires a whole
final line of the suggestion to match the suffix.

## Alternatives considered

- Client-supplied baseline text would keep the daemon's preview cache small.
  The browser and editor would each have to reproduce the same bytes, including
  BOM and mixed line endings. The shared snapshot binds the bytes and display
  to the same card.
- Sending the old `shown` field would let an older CLI accept revisions. Its
  pre-write check compares normalized text before acquiring the mutation
  queue, and its preview route has no HEAD support. The capability header
  keeps the current approval contract independent of the installed CLI version.
- Mutating arguments for a same-name override would let tools with the
  built-in schema receive corrected text. The wrapper cannot infer how an
  arbitrary executor interprets those arguments or whether it checks the
  snapshot before writing.
- An untitled right-hand diff document would provide editing out of the box.
  Saving it can lead to a filesystem picker in the middle of an approval. The
  file provider can keep the draft in memory while the original side stays
  read-only. An untitled document is appropriate after rejection, when saving
  to another path is the user's own action.

## Consequences

- Full preview text lives for the duration of a pending card. The preview caps
  bound storage and matching work, and settling the card frees its server cache.
- The write check serializes cooperating file tools in the same process.
  External filesystem writers can still act between verification and the
  filesystem write.
- `packages/coding-agent/test/webui-ide-context.test.ts` exercises two queued
  approvals, changed bytes, path prefixes, the final newline, the capability
  header, and refusal before an unsupported override runs.
  `packages/coding-agent/test/webui-completions.test.ts` verifies offline mode
  and provider cancellation with a loopback fixture.
- `plugins/vsc/test/change-diff.test.ts` covers preview-only daemons, HEAD
  responses, and non-ASCII revisions with and without a BOM in the proposed file.
- `plugins/vsc/test/supervisor.test.ts`, `plugins/vsc/test/workspace-servers.test.ts`,
  `plugins/vsc/test/ide-channel.test.ts`, and `packages/extra/test/ide-context.test.ts`
  exercise fragmented readiness output, server ownership, stream backpressure,
  and snapshot expiry.
