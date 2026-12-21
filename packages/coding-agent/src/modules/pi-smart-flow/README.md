# @NekoSekaiMoe/pi-smart-flow

A lightweight experience layer for the [Pi coding agent](https://github.com/badlogic/pi-mono), built to complement [pi-subagents](https://www.npmjs.com/package/pi-subagents). Two pieces, no orchestration runtime:

## 1. `bash_bg` — adaptive shell

Ported from pi-maestro-flow. Six actions: `run | start | status | wait | kill | list`.

- `run` (recommended default) blocks like the built-in `bash` tool for up to `timeout` seconds; if the command is still running it auto-backgrounds and returns a `jobId`. Completion injects a `bash-bg-complete` message with `triggerTurn`, so the agent wakes up on its own — no polling.
- Output is captured to a temp log file (16 MB cap, 64 KB in-memory tail); `kill` terminates the whole process tree (SIGTERM → SIGKILL escalation; `taskkill /T /F` on Windows).
- Re-announces running jobs after compaction; kills all jobs on session shutdown (no orphans).
- Emits `bash-bg:update` / answers `bash-bg:query` events for any UI that wants a live job panel.
- `/kill-bashbg` stops jobs without the model: no argument stops every running job, `<jobId>` stops one, `list` shows them.

## 2. Compact thinking

Hides raw thinking blocks and shows a ≤3-line summary instead, so the transcript stays readable. Toggle with `/compact-thinking [on|off]`; the setting is persisted in the agent directory.

> **Not registered:** `observe` was removed from the entry point in 2026-09 (`bash_bg`’s `wait` covers it); no `observe` tool is exposed on load. Its ported helper `src/observe.ts` is unreferenced and kept only as a record of the removed tool. `src/observation.ts` is a separate, still-used helper: `bash-bg.ts` imports its observation primitives directly.

## Usage

```bash
pi -e ./src/index.ts
pi install npm:@NekoSekaiMoe/pi-smart-flow
```

No config files. Both pieces activate on load; the commands are `/kill-bashbg` and `/compact-thinking`.

## Attribution

`src/bash-bg.ts`, `src/observation.ts`, and `src/quiet-render.ts` are ported from [pi-maestro-flow](https://github.com/catlog22/pi-maestro-flow) (MIT, Copyright (c) 2026 catlog22). The dormant `src/observe.ts` is ported from pi-maestro-flow’s teammate extension; all were decoupled from their teammate runtime.

## License

BSD-2-Clause (ported files remain MIT © catlog22, as noted in their headers).
