/**
 * pi-ui — RegisteredModule entry point
 *
 * Reskins Pi's interactive TUI to match a Codex-style look:
 *
 *   - an open gradient input frame with an embedded model/provider toolbar,
 *   - a one-line footer that preserves extension statuses and right-aligns
 *     context, token, and cost data,
 *   - an animated "Working (Ns · esc to interrupt)" shimmer,
 *   - flat Codex-style tool-call rows (`● Ran <cmd>` / `└ <output>`) for the
 *     built-in tools, and automatically for every other tool via
 *     registerToolRowRenderer.
 *   - subagent-widget.ts -> Claude-style background-agent progress trees,
 *     separate from the parent's read/list/search history
 *   - subagent-viewer.ts -> a read-only background-task list and detail dialog
 *   - thinking.ts -> Codex-style thinking rows styled like tool rows
 *     (`• Thinking Ns` live tail, `• Thought for Ns` + model-written summary,
 *     ctrl+t to expand) and removal of the now-superseded "Hide thinking"
 *     settings entry
 *   - section-heading.ts -> the `/status` section headings ([Context],
 *     [Skills], …): the palette's own color, or pi-ui's frame gradient
 *
 * Wiring only. Each concern lives in its own module and is installed against
 * documented ModuleApi / ModuleUIContext methods — no component prototypes are
 * patched:
 *   - editor: none — the default composer stays; input frame and menu
 *     direction belong to the core TUI, not the reskin
 *   - footer.ts   -> ctx.ui.setFooter() status toolbar with right-aligned
 *     extension statuses (ctx.ui.setStatus channel) and shell-mode label
 *   - thinking.ts -> pi.registerAssistantMessageRenderer() for the row body,
 *     pi.registerShortcut("ctrl+t") for expansion, and
 *     pi.registerSettingsItem() row "Thinking display" plus
 *     pi.unregisterSettingsItem("hide-thinking") to retire the superseded one
 *   - working.ts  -> pi.registerWorkingIndicator() (also mirrors
 *     @zhushanwen/pi-todo steps into the Working line)
 *   - tools.ts    -> pi.registerToolRenderer() for the built-in rows (row
 *     drawing only, the session keeps its own definitions),
 *     pi.registerToolRowRenderer() for everything else, and
 *     pi.registerShellRenderer() for `!` command rows
 *
 * The todo extension's own plan widget is suppressed here (suppressTodoWidget)
 * because the Working line already tracks the current step. `redrawWidget`
 * records the suppression, so it survives the host rebuilding its widget table
 * on /new, /resume, /fork and /reload without pi-ui watching those events.
 *
 * Registrations on pi are made ONCE at load so they don't stack across session
 * switches/reloads. The per-session setter (footer) is a replacing setter
 * rather than an accumulating registration, so calling it per start is safe.
 * Everything visual is guarded to ctx.mode === "tui"; other modes
 * (rpc/print/json) keep Pi's defaults.
 *
 * Usage:
 *   pi -e ./src/index.ts
 *   pi install npm:@NekoSekaiMoe/pi-ui
 */

import type {
  ModuleApi,
  ModuleCommandsSurface,
  ModuleEventsSurface,
  ModuleRenderingSurface,
  ModuleActionsSurface,
  ModuleSettingsSurface,
} from "@nanopi/pi-coding-agent";
import { installFooter } from "./footer.ts";
import { installSectionHeadingStyle } from "./section-heading.ts";
import { installExternalToolRenderers, installShellRenderer, installToolRenderers, installWriteDiffHooks } from "./tools.ts";
import { SUBAGENT_VIEW_CHANNEL } from "../../shared-channels.ts";
import {
  EXPLORING_MESSAGE_TYPE,
  exploringHistoryRenderer,
  installExploringBlock,
  skinSubagentWidget,
} from "./subagent-widget.ts";
import {
  type SubagentViewerBridge,
  createSubagentViewerBridge,
  viewEntries,
} from "./subagent-viewer.ts";
import { installThinkingDisplay } from "./thinking.ts";
import { captureTerminalWidth, installWorking } from "./working.ts";

export default function (pi: ModuleEventsSurface &
  ModuleRenderingSurface &
  ModuleActionsSurface &
  ModuleCommandsSurface &
  ModuleSettingsSurface) {
  let openViewer: (() => void) | undefined;
  pi.registerCommand("subagents", {
    description: "View background agents and their reports (read-only)",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui" || !ctx.hasUI) {
        ctx.ui.notify("/subagents requires interactive mode", "error");
        return;
      }
      if (!openViewer) {
        ctx.ui.notify("No subagents in this session.", "warning");
        return;
      }
      openViewer();
    },
  });

  // Patch renderer lookup before any restored tool components are created.
  // This changes only presentation; extension-owned execute functions remain
  // registered and invoked as-is. The patch covers every tool pi-ui does not
  // re-register itself, so new extension tools get flat rows automatically.
  //
  // It is installed ONCE for the process lifetime and intentionally NOT
  // restored on session_shutdown: that event also fires on session switches
  // (/resume, /new, fork), and restoring there would silently revert
  // grep/find/web/etc. to Pi's bordered default for the rest of the
  // process, since nothing reinstalls the patch between sessions.
  installExternalToolRenderers(pi);
  installShellRenderer(pi);

  // Codex-style thinking rows in tool-row style ("• Thinking Ns" + latest
  // line while streaming, "• Thought for Ns" + the model's own one-sentence
  // summary afterwards), ctrl+t expansion, and removal of the "Hide thinking"
  // settings entry. Registered once for the same reason as the renderer
  // redirect above; the theme reaches it through the render context.
  installThinkingDisplay(pi);

  // The read/list/search group: rows land in the chat in finish order and the
  // live header under the editor closes when a turn stops exploring. The
  // history rows need an explicit message renderer: the default custom-message
  // panel would wrap each one in a `[pi-ui-exploring]` box.
  installExploringBlock(pi as unknown as ModuleApi);
  pi.registerMessageRenderer(EXPLORING_MESSAGE_TYPE, exploringHistoryRenderer);

  // Register Codex-style tool renderers at load time. The built-ins get a
  // `registerToolRenderer` resolver, which swaps only how the row is drawn:
  // re-registering `read`/`bash`/`ls` by name would replace the session's own
  // definitions, dropping the toolOutput limits, shellPath, and shell backends
  // they were built with. Renderers only run in TUI mode.
  try {
    installToolRenderers(pi);
  } catch {
    // Never let a rendering swap block extension load.
  }
  installWriteDiffHooks(pi);

  // Register the working-indicator lifecycle handlers once (pi.on has no
  // unregister — registering per session_start would stack duplicate timers).
  installWorking(pi);

  // (Re)apply the footer for each session. It is a replacing setter, not an
  // accumulating registration, so calling it per start is safe. The editor
  // stays the default composer: pi-ui deliberately ships no custom input
  // frame (see the pi-ui note in .agents/notes).
  let viewerBridge: SubagentViewerBridge | undefined;
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    installSectionHeadingStyle(pi, ctx.ui.theme);
    skinSubagentWidget(ctx.ui);
    installFooter(ctx);
    // The working row is one line inside the editor frame, so it needs the
    // width to fold its own label instead of wrapping onto a second line.
    captureTerminalWidth(process.stdout.columns || 0);

    viewerBridge?.dispose();
    const ui = ctx.ui;
    let repaintViewer = (): void => {};
    viewerBridge = createSubagentViewerBridge({
      theme: ui.theme,
      invalidate: () => repaintViewer(),
      onClose: () => undefined,
      getEditorText: () => ui.getEditorText(),
      subscribe: (listener) => {
        const stop = ui.channel(SUBAGENT_VIEW_CHANNEL).transform((content) => {
          listener(viewEntries(content));
          return undefined;
        });
        // A transform registered after the producer's first write sees that
        // write replayed by the channel host, so no separate read is needed.
        return stop;
      },
      open: (factory) => {
        void ui.custom((tui, _theme, _kb, done) => {
          const component = factory(() => {
            repaintViewer = () => {};
            done(undefined);
          }, tui.terminal.rows);
          repaintViewer = () => tui.requestRender();
          return {
            invalidate: () => component.invalidate(),
            handleInput: (data) => component.handleInput(data),
            handleMouse: (event) => component.handleMouse(event),
            render: (width) => {
              component.setHeight(tui.terminal.rows);
              return component.render(width);
            },
          };
        }, {
          overlay: true,
          overlayOptions: {
            anchor: "bottom-center",
            width: "100%",
            maxHeight: "100%",
            margin: { left: 0, right: 0, bottom: 0 },
          },
        });
      },
    });
    const bridge = viewerBridge;
    openViewer = () => bridge.open();
    const stopInput = ui.onTerminalInput((data, context) => bridge.onInput(data, context) ?? undefined);
    const previousDispose = bridge.dispose.bind(bridge);
    bridge.dispose = () => {
      stopInput();
      openViewer = undefined;
      previousDispose();
    };
  });
}
