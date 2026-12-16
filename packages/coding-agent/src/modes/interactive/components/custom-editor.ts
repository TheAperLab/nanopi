import {
	Editor,
	type EditorComponent,
	type EditorOptions,
	type EditorTheme,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@nanopi/pi-tui";
import type { AppKeybinding, KeybindingsManager } from "../../../core/keybindings.ts";
import type { SettingsManager } from "../../../core/settings-manager.ts";
import { getEditorTheme, theme } from "../theme/theme.ts";
import type { StatusIndicator } from "./status-indicator.ts";

export type CustomEditorOptions = EditorOptions & {
	/** Render working, compaction, summarization, and retry status in the editor's top border. */
	embedWorkingStatus?: boolean;
};

const colorPrompt = {
	standard: (text: string) => theme.fg("modeMinimal", text),
	shell: (text: string) => theme.fg("modeYolo", text),
	plan: (text: string) => theme.fg("bashMode", text),
};

export function updateComposerPrompt(editor: EditorComponent, shell: boolean, plan: boolean): void {
	editor.setPrompt?.("> ", colorPrompt[shell ? "shell" : plan ? "plan" : "standard"]);
	editor.setShellMode?.(shell);
}

export function createInteractiveComposer(
	tui: TUI,
	keybindings: KeybindingsManager,
	settings: Pick<SettingsManager, "getEditorPaddingX" | "getAutocompleteMaxVisible">,
): CustomEditor {
	return new CustomEditor(tui, getEditorTheme(), keybindings, {
		paddingX: settings.getEditorPaddingX(),
		autocompleteMaxVisible: settings.getAutocompleteMaxVisible(),
		autocompleteDirection: "above",
		embedWorkingStatus: true,
		style: "composer",
		prompt: "> ",
		promptColor: colorPrompt.standard,
		placeholder: "Type anything...",
	});
}

/**
 * Custom editor that handles app-level keybindings for coding-agent.
 */
export class CustomEditor extends Editor {
	private keybindings: KeybindingsManager;
	private workingStatusIndicator: StatusIndicator | undefined;
	/** Blank rows kept between the embedded status and the input (composer style only). */
	private statusPadRowCount = 0;
	public readonly embedWorkingStatus: boolean;
	public actionHandlers: Map<AppKeybinding, () => void> = new Map();

	// Special handlers that can be dynamically replaced
	public onEscape?: () => void;
	public onCtrlD?: () => void;
	public onPasteImage?: () => void;
	/** Handler for extension-registered shortcuts. Returns true if handled. */
	public onExtensionShortcut?: (data: string) => boolean;

	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, options?: CustomEditorOptions) {
		super(tui, theme, options);
		this.keybindings = keybindings;
		this.embedWorkingStatus = options?.embedWorkingStatus ?? false;
	}

	setWorkingStatusIndicator(indicator: StatusIndicator | undefined): void {
		this.workingStatusIndicator = indicator;
	}

	protected override renderTopBorder(width: number, hiddenAbove: number, hiddenBelow: number): string {
		if (!this.embedWorkingStatus || !this.workingStatusIndicator || width <= 0) {
			this.statusPadRowCount = 0;
			return super.renderTopBorder(width, hiddenAbove, hiddenBelow);
		}

		let status = this.workingStatusIndicator.renderInBorder(Math.max(1, width - 5));
		let statusWidth = visibleWidth(status);
		if (statusWidth === 0) {
			this.statusPadRowCount = 0;
			return super.renderTopBorder(width, hiddenAbove, hiddenBelow);
		}

		// Composer style has no rule to embed into: the status shares the blank
		// padding row, left-aligned, with the scroll indicator right-aligned.
		// A blank row is kept below the status so it does not touch the input.
		this.statusPadRowCount = this.composerStyle ? 1 : 0;
		const overflowLabel = hiddenAbove + hiddenBelow > 0 ? `↑ ${hiddenAbove} · ↓ ${hiddenBelow}` : undefined;

		if (this.composerStyle) {
			// A registered row draws its own leading dot at column 0, the same
			// column the tool rows use. The default Loader row keeps its margin.
			const ownedColumn = this.workingStatusIndicator.hasRowRenderer() ? "" : " ";
			const overflowWidth = overflowLabel ? visibleWidth(overflowLabel) : 0;
			if (overflowLabel && overflowWidth + statusWidth + 3 <= width) {
				return (
					ownedColumn +
					status +
					" ".repeat(width - ownedColumn.length - statusWidth - overflowWidth - 1) +
					this.borderColor(overflowLabel) +
					" "
				);
			}
			return `${ownedColumn}${status} `.padEnd(width);
		}

		const borderedOverflowLabel = overflowLabel ? ` ${overflowLabel} ` : undefined;
		const overflowLabelWidth = borderedOverflowLabel ? visibleWidth(borderedOverflowLabel) : 0;
		const overflowStart = Math.floor((width - overflowLabelWidth) / 2);
		const canFitOverflow = () =>
			borderedOverflowLabel !== undefined &&
			overflowLabelWidth + 2 <= width &&
			overflowStart - (3 + statusWidth + 1) >= 1;

		if (borderedOverflowLabel && !canFitOverflow()) {
			status = this.workingStatusIndicator.renderSpinnerInBorder(width);
			statusWidth = visibleWidth(status);
		}

		if (canFitOverflow()) {
			const leftBlockWidth = 3 + statusWidth + 1;
			return (
				this.borderColor("── ") +
				status +
				this.borderColor(
					` ${"─".repeat(overflowStart - leftBlockWidth)}${borderedOverflowLabel}${"─".repeat(width - overflowStart - overflowLabelWidth)}`,
				)
			);
		}

		if (width >= statusWidth + 5) {
			return this.borderColor("── ") + status + this.borderColor(` ${"─".repeat(width - statusWidth - 4)}`);
		}

		status = this.workingStatusIndicator.renderSpinnerInBorder(width);
		statusWidth = visibleWidth(status);
		const prefixWidth = Math.min(3, Math.max(0, width - statusWidth));
		return (
			this.borderColor("─".repeat(prefixWidth)) +
			status +
			this.borderColor("─".repeat(Math.max(0, width - prefixWidth - statusWidth)))
		);
	}

	/** Number of rendered rows above the top border (autocomplete menus opened upwards). */
	private aboveMenuRowCount(): number {
		return this.autocompleteAbove ? this.renderedAutocompleteHeight : 0;
	}

	override render(width: number): string[] {
		const rows = super.render(width);
		if (this.statusPadRowCount > 0) {
			rows.splice(this.aboveMenuRowCount() + 1, 0, " ".repeat(Math.max(0, width)));
		}
		return rows;
	}

	override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		// The status pad row sits between the top border and the input; fold it
		// away so clicks map onto the base geometry the Editor hit-tests with.
		if (this.statusPadRowCount > 0 && event.y > this.aboveMenuRowCount()) {
			return super.handleMouse({ ...event, y: event.y - this.statusPadRowCount });
		}
		return super.handleMouse(event);
	}

	/**
	 * Register a handler for an app action.
	 */
	onAction(action: AppKeybinding, handler: () => void): void {
		this.actionHandlers.set(action, handler);
	}

	handleInput(data: string): void {
		// Check extension-registered shortcuts first
		if (this.onExtensionShortcut?.(data)) {
			return;
		}

		// Selection page keys move an open autocomplete menu before app actions run. This lets a user
		// who rebinds `app.clipboard.pasteImage` to pageup/pagedown still page a menu that is open.
		if (
			this.isShowingAutocomplete() &&
			(this.keybindings.matches(data, "tui.select.pageUp") || this.keybindings.matches(data, "tui.select.pageDown"))
		) {
			super.handleInput(data);
			return;
		}

		// Check for clipboard paste keybinding
		if (this.keybindings.matches(data, "app.clipboard.pasteImage")) {
			this.onPasteImage?.();
			return;
		}

		// Check app keybindings first

		// Escape/interrupt - only if autocomplete is NOT active
		if (this.keybindings.matches(data, "app.interrupt")) {
			if (!this.isShowingAutocomplete()) {
				// Use dynamic onEscape if set, otherwise registered handler
				const handler = this.onEscape ?? this.actionHandlers.get("app.interrupt");
				if (handler) {
					handler();
					return;
				}
			}
			// Let parent handle escape for autocomplete cancellation
			super.handleInput(data);
			return;
		}

		// Exit (Ctrl+D) - only when editor is empty
		if (this.keybindings.matches(data, "app.exit")) {
			if (this.getText().length === 0) {
				const handler = this.onCtrlD ?? this.actionHandlers.get("app.exit");
				if (handler) handler();
				return;
			}
			// Fall through to editor handling for delete-char-forward when not empty
		}

		// Explicit history bindings take precedence over app actions while the editor is focused.
		// This lets users bind Ctrl+P even though it cycles models by default.
		if (
			this.keybindings.matches(data, "tui.editor.historyPrevious") ||
			this.keybindings.matches(data, "tui.editor.historyNext")
		) {
			super.handleInput(data);
			return;
		}

		// Follow-up submit (Alt+Enter) applies the selected autocomplete suggestion just like Enter does.
		const followUpHandler = this.actionHandlers.get("app.message.followUp");
		if (followUpHandler && this.keybindings.matches(data, "app.message.followUp")) {
			if (this.confirmAutocomplete() === "applied") {
				return;
			}
			if (this.acceptGhostSuggestion() !== null) {
				this.onChange?.(this.getText());
			}
			followUpHandler();
			return;
		}

		// Check all other app actions
		for (const [action, handler] of this.actionHandlers) {
			if (
				action !== "app.interrupt" &&
				action !== "app.exit" &&
				action !== "app.message.followUp" &&
				this.keybindings.matches(data, action)
			) {
				handler();
				return;
			}
		}

		// Pass to parent for editor handling
		super.handleInput(data);
	}
}
