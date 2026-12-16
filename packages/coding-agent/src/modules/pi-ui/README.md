# @NekoSekaiMoe/pi-ui

A UI reskin for the [Pi coding agent](https://github.com/badlogic/pi-mono) that
gives the interactive TUI a Codex-style look:

- **Default composer** — the stock borderless `› ` input stays; pi-ui ships no
  custom editor frame. The slash-command menu direction belongs to the core
  editor (`autocompleteDirection`), not the reskin.- **Single-line status toolbar** — `used xk/yk · / for more details`
  (used/context-window from real Pi context usage), with right-aligned
  extension statuses (`ctx.ui.setStatus()` channel) and a yellow `shell`
  label in shell mode. The usage line truncates first when the width cannot
  fit both.
- **Animated status shimmer** — `· Working (9s · esc to interrupt)` with a
  moving rainbow gradient and a live elapsed counter. Retry countdowns
  and context compaction use the same shimmer while preserving their status
  details. Once the agent settles, a persistent `Worked for 9s` transcript row
  records the full run time.
- **Todo plan hijack** — when a todo extension (e.g. `@zhushanwen/pi-todo`)
  creates a plan, the transcript keeps a single `● Plan created · N steps` tool
  row (the full list stays in that extension's own widget/status). Later todo
  updates render nothing at all — the Working line silently glides to the next
  step: `1/3 · implement rainbow shimmer (9s · esc to interrupt)`. Finished or
  cleared plans fall back to the plain `Working` label; failed updates still
  surface their error row. The extension's own plan widget above the editor is
  suppressed (`setWidget("todo")` writes are forced to `undefined`) since the
  Working line already tracks the current step.
- **Flat Codex-style tool rows** — the built-in tools render as a status-dot
  title row plus a `└ …` output sub-row:

  ```
  • Running rg --files
  • Ran rg --files
    └ execution error: …
  • Ran ls
    └ (no output)
  ```

## Usage

```bash
pi -e ./src/index.ts          # run from a checkout
pi install npm:@NekoSekaiMoe/pi-ui
```

Everything visual is gated to interactive (TUI) mode. In `rpc`, `print`, and
`json` modes the extension is inert and Pi's defaults are used.

## How it works

The extension is wiring only (`src/index.ts`); each concern is a small module
built on documented `ModuleApi` (`@nanopi/pi-coding-agent/modules`) and
`ModuleUIContext` methods:

| Module        | Module API                                          | What it does                                    |
| ------------- | --------------------------------------------------- | ----------------------------------------------- |
| `footer.ts`   | `ctx.ui.setFooter()`                                | `used xk/yk` single-line toolbar + status badges |
| `working.ts`  | Working UI methods + guarded TUI `Loader` hook       | Status shimmer + elapsed transcript row         |
| `tools.ts`    | `nanopi.registerToolRenderer()` + `nanopi.registerToolRowRenderer()` | Flat tool rows and edit/write diffs             |
| `gradient.ts` | —                                                   | Truecolor gradient helpers                      |

The tool-row restyle draws `bash`, `read`, `edit`, `write`, and `ls` through a
`registerToolRenderer` resolver: only the row is swapped, while the tool
definitions stay the ones the session built, with the configured `toolOutput`
limits, `shellPath`, and shell backends. `write` captures the previous file
contents on `tool_call` and adds the diff on `tool_result`, so its result
carries the same display-oriented diff `edit` already returns without wrapping
`execute`. Diff rows include `(+added -removed)` totals and collapse long
changes behind the normal tool expand shortcut.

Shell results keep an up-to-seven-line collapsed preview (three leading lines,
a hidden line count, and three trailing lines when output is longer). Every
other tool — `grep` and `find`, extension tools like `fffind`, `ffgrep`,
`web`, `batch_web_fetch`, `ask_user_question`, and `subagent`, plus any
tool added later by newly installed extensions or MCP servers — is covered
automatically: Pi UI redirects the TUI renderer lookups on
`ToolExecutionComponent` to the same flat rows without touching the owning
extension's definition or execution. Tools with a curated entry get tailored
verbs (`Searched`, `Fetched`, …); unknown tools get a derived
`Running <name>` row whose label comes from common argument keys or a compact
JSON summary. Subagent calls keep an `Agent (scope)` preview with a compact
status row; expanding the tool output retains its diagnostic text. Pending
subagents appear in a separate tree with elapsed time, available tool/token
counts, and their latest tool activity. Short terminals use compact task rows.
The redirect is process-lifetime and survives session switches, so FFF or other
extension implementations keep their flat rendering regardless of package
load order.

## Subagent viewer

Use `/subagents`, or press Down with an empty editor, to open the read-only
**Background tasks** list. Up/Down selects a job; Enter opens its details.
Details show recent progress, the full prompt, and the report or error, updating
while the job runs. Esc returns to the list; Esc from the list closes it.
Long reports wrap and support paging. Navigation and hints follow the configured
selection keybindings. Draft editor text is not consumed or changed.

The live tree and viewer share the display data in `../shared-channels.ts`;
`src/subagent-presentation.ts` owns their status and counter formatting.
Counters unavailable from an external runner or restored job are omitted.

## Version coupling

The tool-row restyle depends on Pi internals that are not part of the stable
extension contract:

- the private renderer lookup methods on the exported `ToolExecutionComponent`
  used to normalize externally registered tool rows,
- the TUI `Loader.updateDisplay` implementation used to style retry and
  compaction statuses, and
- the `ToolRenderContext` flags (`executionStarted`, `argsComplete`, `isPartial`,
  `isError`).

Verified against **pi-coding-agent 0.81.0** (the current lockfile version). Each
internal hook is guarded by shape checks and `try`/`catch`; incompatible shapes
keep Pi's default rendering. Prototype changes are restored on session shutdown.
The normal Working indicator, elapsed entry, and footer use
stable public APIs.

## Limitations

- The `›` user-message line and generic assistant-text styling are not
  reskinnable through the public API and are left as-is.
- Truecolor shimmer and gradient colors require a truecolor-capable terminal; elsewhere they
  degrade to the nearest supported color (text stays intact).

## License

BSD-2-Clause.
