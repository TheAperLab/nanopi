import { Container, type MarkdownTheme, Spacer, type TUI } from "@nanopi/pi-tui";
import type { CloudResponsePart, CloudToolCall, CloudTurn } from "../../../cloud/chat.ts";
import { object } from "../../../cloud/github.ts";
import { createAllToolRenderers } from "../../../core/tools/renderers/index.ts";
import { AssistantMessageComponent } from "./assistant-message.ts";
import { BashExecutionComponent } from "./bash-execution.ts";
import { ToolExecutionComponent, type ToolRenderers } from "./tool-execution.ts";
import { UserMessageComponent } from "./user-message.ts";

interface TurnRow {
	turn: CloudTurn;
	streaming: boolean;
	container: Container;
	parts: Map<string, { part: CloudResponsePart; component: AssistantMessageComponent | ToolExecutionComponent }>;
	error: AssistantMessageComponent;
	shell?: BashExecutionComponent;
}

function toolArguments(part: CloudToolCall, safeText: (text: string) => string): unknown {
	if (!part.input) return undefined;
	try {
		const args: unknown = JSON.parse(part.input, (_key, value: unknown) => {
			if (typeof value === "string") return safeText(value);
			if (value && typeof value === "object" && !Array.isArray(value)) {
				return Object.fromEntries(Object.entries(value).map(([key, entry]) => [safeText(key), entry]));
			}
			return value;
		});
		const range = object(args).view_range;
		if (part.name === "view" && Array.isArray(range)) {
			const [first, last]: unknown[] = range;
			if (typeof first === "number" && first > 0 && Number.isSafeInteger(first)) {
				const limit =
					typeof last === "number" && Number.isSafeInteger(last) && last >= first ? last - first + 1 : undefined;
				return { ...object(args), offset: first, limit };
			}
		}
		return args;
	} catch {
		return { input: safeText(part.input) };
	}
}

/** Render remote turns with the interactive session's message components. */
export class CloudTranscript extends Container {
	readonly #rows = new Map<string, TurnRow>();
	readonly #ui: TUI;
	readonly #settings: { markdownTheme: MarkdownTheme; outputPad: number; hideThinking: boolean };
	readonly #safeText: (text: string) => string;
	readonly #toolRenderers: Readonly<Record<string, ToolRenderers>> = createAllToolRenderers();
	#expanded = false;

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
				const container = new Container();
				const error = new AssistantMessageComponent(undefined, hideThinking, markdownTheme, undefined, outputPad);
				row = { turn, streaming, container, error, parts: new Map() };
				if (supportsShell && turn.prompt.startsWith("!")) {
					row.shell = new BashExecutionComponent(
						this.#safeText(turn.prompt.slice(1).trim()),
						this.#ui,
						false,
						outputPad,
					);
					row.shell.setExpanded(this.#expanded);
					container.addChild(row.shell);
				} else {
					if (this.children.length > 0) container.addChild(new Spacer(1));
					if (turn.prompt)
						container.addChild(new UserMessageComponent(this.#safeText(turn.prompt), markdownTheme, outputPad));
				}
				this.addChild(container);
				this.#rows.set(turn.id, row);
			}
			if (row.shell) {
				row.shell.setOutput(this.#safeText(turn.shellOutput ?? ""));
				if (!streaming) row.shell.setComplete(turn.shellExitCode, turn.stopReason === "aborted");
			}
			row.container.removeChild(row.error);
			for (const [id, part] of turn.parts) {
				const previous = row.parts.get(id);
				if (previous?.part === part && row.streaming === streaming && row.turn.stopReason === turn.stopReason)
					continue;
				let component = previous?.component;
				if (part.kind === "markdown") {
					if (!(component instanceof AssistantMessageComponent)) {
						component = new AssistantMessageComponent(
							undefined,
							hideThinking,
							markdownTheme,
							undefined,
							outputPad,
						);
						row.container.addChild(component);
					}
					component.updateContent(
						{ content: [{ type: "text", text: this.#safeText(part.text) }], stopReason: "stop" },
						streaming,
					);
					row.parts.set(id, { part, component });
					continue;
				}
				const args = toolArguments(part, this.#safeText);
				const previousTool = previous?.part.kind === "tool" ? previous.part : undefined;
				if (
					!(component instanceof ToolExecutionComponent) ||
					previousTool?.name !== part.name ||
					previousTool.label !== part.label
				) {
					const index = component ? row.container.children.indexOf(component) : -1;
					const name = part.name === "view" ? "read" : part.name === "glob" ? "find" : part.name;
					const renderer = Object.hasOwn(this.#toolRenderers, name) ? this.#toolRenderers[name] : undefined;
					component = new ToolExecutionComponent(
						this.#safeText(renderer ? name : part.label),
						id,
						args,
						{ outputPad },
						renderer ?? {},
						this.#ui,
						"/",
					);
					component.setExpanded(this.#expanded);
					if (index === -1) row.container.addChild(component);
					else row.container.children.splice(index, 1, component);
				} else component.updateArgs(args);
				if (part.status !== "streaming") component.setArgsComplete();
				if (part.status === "running") component.markExecutionStarted();
				const finished = part.status === "completed" || part.status === "cancelled";
				const isError = part.isError === true || (!finished && turn.stopReason !== undefined);
				const output = part.output || (isError && !finished ? "Tool call interrupted." : "");
				if (output || finished || isError || previousTool?.output) {
					component.updateResult(
						{ content: output ? [{ type: "text", text: this.#safeText(output) }] : [], isError },
						streaming && !finished,
					);
				}
				row.parts.set(id, { part, component });
			}
			row.error.updateContent(
				{
					content: [],
					stopReason: turn.stopReason ?? "stop",
					errorMessage: turn.errorMessage ? this.#safeText(turn.errorMessage) : undefined,
				},
				streaming,
			);
			row.container.addChild(row.error);
			row.turn = turn;
			row.streaming = streaming;
		}
	}

	toggleExpanded(): void {
		this.#expanded = !this.#expanded;
		for (const { parts, shell } of this.#rows.values()) {
			shell?.setExpanded(this.#expanded);
			for (const { component } of parts.values()) {
				if (component instanceof ToolExecutionComponent) component.setExpanded(this.#expanded);
			}
		}
		this.#ui.requestRender();
	}

	override clear(): void {
		for (const row of this.#rows.values()) {
			if (row.streaming) row.shell?.setComplete(undefined, false);
		}
		this.#rows.clear();
		super.clear();
	}
}
