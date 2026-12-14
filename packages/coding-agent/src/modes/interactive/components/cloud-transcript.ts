import { Container, type MarkdownTheme, Spacer, type TUI } from "@nanopi/pi-tui";
import type { CloudTurn } from "../../../cloud/chat.ts";
import { AssistantMessageComponent } from "./assistant-message.ts";
import { BashExecutionComponent } from "./bash-execution.ts";
import { UserMessageComponent } from "./user-message.ts";

interface TurnRow {
	turn: CloudTurn;
	streaming: boolean;
	assistant: AssistantMessageComponent;
	shell?: BashExecutionComponent;
}

/** Render remote turns with the interactive session's message components. */
export class CloudTranscript extends Container {
	readonly #rows = new Map<string, TurnRow>();
	readonly #ui: TUI;
	readonly #settings: { markdownTheme: MarkdownTheme; outputPad: number; hideThinking: boolean };
	readonly #safeText: (text: string) => string;

	constructor(
		ui: TUI,
		settings: { markdownTheme: MarkdownTheme; outputPad: number; hideThinking: boolean },
		safeText: (text: string) => string,
	) {
		super();
		this.#ui = ui;
		this.#settings = settings;
		this.#safeText = safeText;
	}

	update(turns: ReadonlyMap<string, CloudTurn>, activeTurnId: string, supportsShell: boolean): void {
		const { markdownTheme, outputPad, hideThinking } = this.#settings;
		for (const turn of turns.values()) {
			const streaming = turn.id === activeTurnId;
			let row = this.#rows.get(turn.id);
			if (row?.turn === turn && row.streaming === streaming) continue;
			if (!row) {
				const assistant = new AssistantMessageComponent(
					undefined,
					hideThinking,
					markdownTheme,
					undefined,
					outputPad,
				);
				if (supportsShell && turn.prompt.startsWith("!")) {
					const shell = new BashExecutionComponent(
						this.#safeText(turn.prompt.slice(1).trim()),
						this.#ui,
						false,
						outputPad,
					);
					this.addChild(shell);
					row = { turn, streaming, assistant, shell };
				} else {
					if (this.children.length > 0) this.addChild(new Spacer(1));
					this.addChild(new UserMessageComponent(this.#safeText(turn.prompt), markdownTheme, outputPad));
					row = { turn, streaming, assistant };
				}
				this.addChild(assistant);
				this.#rows.set(turn.id, row);
			}
			if (row.shell) {
				row.shell.setOutput(this.#safeText(turn.shellOutput ?? ""));
				if (!streaming) row.shell.setComplete(turn.shellExitCode, turn.stopReason === "aborted");
			}
			row.assistant.updateContent(
				{
					content: [...turn.parts.values()].map((text) => ({ type: "text", text: this.#safeText(text) })),
					stopReason: turn.stopReason ?? "stop",
					errorMessage: turn.errorMessage ? this.#safeText(turn.errorMessage) : undefined,
				},
				streaming,
			);
			row.turn = turn;
			row.streaming = streaming;
		}
	}

	override clear(): void {
		for (const row of this.#rows.values()) {
			if (row.streaming) row.shell?.setComplete(undefined, false);
		}
		this.#rows.clear();
		super.clear();
	}
}
