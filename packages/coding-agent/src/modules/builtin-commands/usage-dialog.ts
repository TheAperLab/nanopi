import { stripVTControlCharacters } from "node:util";
import {
	type Component,
	clampScrollOffset,
	type OverlayOptions,
	pageScrollOffset,
	Text,
	type TUI,
	truncateToWidth,
} from "@nanopi/pi-tui";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import type { ModuleUIContext } from "../../core/modules/types.ts";
import { formatKeyText } from "../../modes/interactive/components/keybinding-hints.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";

type UsageDialogHost = { signal?: AbortSignal } & (
	| { ui: Pick<ModuleUIContext, "custom"> }
	| { tui: TUI; theme: Theme; keybindings: KeybindingsManager }
);

const overlayOptions: OverlayOptions = { anchor: "bottom-center", width: "100%", maxHeight: "100%" };

/** Show the report while it loads, in the same bottom-docked overlay as /context. */
export async function showUsageDialog(
	ctx: UsageDialogHost,
	load: (signal: AbortSignal) => Promise<string>,
	labels: { title: string; loading: string } = {
		title: "Subscription Usage",
		loading: "Checking subscription quotas…",
	},
): Promise<void> {
	const hostSignal = ctx.signal;
	if (hostSignal?.aborted) return;

	const controller = new AbortController();
	const signal = hostSignal ? AbortSignal.any([hostSignal, controller.signal]) : controller.signal;
	try {
		const createView = (tui: TUI, theme: Theme, keybindings: KeybindingsManager, done: () => void): Component => {
			const report = new Text(labels.loading, 1, 0);
			const setReport = (text: string) => {
				if (signal.aborted) return;
				report.setText(stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ""));
				tui.requestRender();
			};
			// A queued factory can run after its host signal has aborted.
			if (signal.aborted) {
				done();
			} else {
				hostSignal?.addEventListener("abort", () => done(), { once: true, signal: controller.signal });
				void load(signal).then(setReport, (error) => {
					setReport(`Could not check usage: ${error instanceof Error ? error.message : String(error)}`);
				});
			}

			let offset = 0;
			let pageRows = 1;
			let totalRows = 0;
			return {
				invalidate: () => report.invalidate(),
				handleInput(input) {
					if (keybindings.matches(input, "tui.select.cancel")) {
						done();
						return;
					}
					const previous = offset;
					if (keybindings.matches(input, "tui.select.up"))
						offset = clampScrollOffset(offset - 1, totalRows, pageRows);
					else if (keybindings.matches(input, "tui.select.down"))
						offset = clampScrollOffset(offset + 1, totalRows, pageRows);
					else if (keybindings.matches(input, "tui.select.pageUp"))
						offset = pageScrollOffset(offset, totalRows, pageRows, -1);
					else if (keybindings.matches(input, "tui.select.pageDown"))
						offset = pageScrollOffset(offset, totalRows, pageRows, 1);
					if (offset !== previous) tui.requestRender();
				},
				render(width) {
					const rows = Math.max(1, tui.terminal.rows);
					const body = report.render(width);
					const drawRules = rows > 4;
					pageRows = Math.max(1, Math.min(body.length, rows - (drawRules ? 4 : 2)));
					totalRows = body.length;
					offset = clampScrollOffset(offset, totalRows, pageRows);
					const view = body.slice(offset, offset + pageRows);
					const header = theme.fg("accent", theme.bold(truncateToWidth(` ${labels.title}`, width)));
					const keys = formatKeyText(keybindings.getKeys("tui.select.cancel").join("/"), { capitalize: true });
					const overflow = offset > 0 || offset + pageRows < totalRows ? " · Scroll for more" : "";
					const hint = theme.fg("dim", truncateToWidth(` ${keys} to close${overflow}`, width));
					const rule = theme.fg("accent", "─".repeat(width));
					return drawRules ? [rule, header, ...view, rule, hint] : [header, ...view, hint].slice(0, rows);
				},
			};
		};
		if ("ui" in ctx) {
			await ctx.ui.custom<void>(createView, { overlay: true, overlayOptions });
		} else {
			const done = Promise.withResolvers<void>();
			const overlay = ctx.tui.showOverlay(
				createView(ctx.tui, ctx.theme, ctx.keybindings, done.resolve),
				overlayOptions,
			);
			try {
				await done.promise;
			} finally {
				overlay.hide();
			}
		}
	} finally {
		controller.abort();
	}
}
