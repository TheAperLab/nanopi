# @NekoSekaiMoe/pi-smart-flow

A lightweight delegation-experience layer for the [Pi coding agent](https://github.com/badlogic/pi-mono), built to complement [pi-subagents](https://www.npmjs.com/package/pi-subagents). Two pieces, no orchestration runtime:

## 1. `bash_bg` — adaptive shell

Ported from pi-maestro-flow. Six actions: `run | start | status | wait | kill | list`.

- `run` (recommended default) blocks like the built-in `bash` tool for up to `timeout` seconds; if the command is still running it auto-backgrounds and returns a `jobId`. Completion injects a `bash-bg-complete` message with `triggerTurn`, so the agent wakes up on its own — no polling.
- Output is captured to a temp log file (16 MB cap, 64 KB in-memory tail); `kill` terminates the whole process tree (SIGTERM → SIGKILL escalation; `taskkill /T /F` on Windows).
- Re-announces running jobs after compaction; kills all jobs on session shutdown (no orphans).
- Emits `bash-bg:update` / answers `bash-bg:query` events for any UI that wants a live job panel.
- `/kill-bashbg` stops jobs without the model: no argument stops every running job, `<jobId>` stops one, `list` shows them.

## 2. `observe` — blocking observation

Ported from pi-maestro-flow. One status/wait/watch interface over pluggable observation providers:

- `status`: one-shot snapshot · `wait`: block on an all/any/count barrier (default timeout 10 min) · `watch`: poll and return the full status-transition timeline.
- Targets are `{ kind, id }`. `bash_bg` registers itself as a provider automatically; other extensions can join via `registerObservationProvider` (see `src/observation.ts`).

## Usage

```bash
pi -e ./src/index.ts
pi install npm:@NekoSekaiMoe/pi-smart-flow
```

No config files. Both pieces activate on load; `/kill-bashbg` is the only command it registers.

## Attribution

`src/bash-bg.ts`, `src/observation.ts`, `src/observe.ts`, and `src/quiet-render.ts` are ported from [pi-maestro-flow](https://github.com/catlog22/pi-maestro-flow) (MIT, Copyright (c) 2026 catlog22), decoupled from its teammate runtime.

## License

BSD-2-Clause (ported files remain MIT © catlog22, as noted in their headers).
