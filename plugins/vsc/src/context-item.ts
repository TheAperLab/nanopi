// Pure builders for the context items the extension posts into the webui's
// composer. The webui renders them into the next chat prompt; the extension
// never needs to know the prompt format.

import type { HostTerminal } from "./terminal-tracker.ts";

export const MAX_TERMINAL_OUTPUT_CHARS = 8_000;
export const MAX_SELECTION_CHARS = 60_000;

export interface SelectionContextItem {
	kind: "selection";
	path: string;
	startLine: number;
	endLine: number;
	language?: string;
	text: string;
	truncated?: boolean;
}

export interface TerminalContextItem {
	kind: "terminal";
	name: string;
	cwd?: string;
	command?: string;
	exitCode?: number | null;
	output: string;
	running?: boolean;
	source?: "selection" | "output";
	truncated?: boolean;
}

export interface CommentContextItem {
	kind: "comment";
	path: string;
	startLine: number;
	endLine: number;
	language?: string;
	text: string;
	comment: string;
	truncated?: boolean;
}

export type ContextItem = SelectionContextItem | TerminalContextItem | CommentContextItem;

export async function pickWorkspaceTerminal(
	snapshot: () => HostTerminal[],
	inWorkspace: (cwd: string) => boolean,
	pick: (items: { id: string; label: string; description: string }[]) => PromiseLike<{ id: string } | undefined>,
): Promise<TerminalContextItem | undefined> {
	const available = (terminal: HostTerminal): terminal is HostTerminal & { cwd: string } =>
		!!terminal.cwd && terminal.shellIntegration === true && inWorkspace(terminal.cwd);
	const items = snapshot()
		.filter(available)
		.map(({ id, name, cwd }) => ({ id, label: name, description: cwd }));
	const selected = await pick(items);
	if (!selected || !items.some((item) => item.id === selected.id)) return undefined;
	const terminal = snapshot().find((item) => item.id === selected.id && available(item));
	return terminal && terminalContextItem(terminal);
}

export function tailOutput(text: string, limit = MAX_TERMINAL_OUTPUT_CHARS): { text: string; truncated: boolean } {
	if (text.length <= limit) return { text, truncated: false };
	return { text: text.slice(text.length - limit), truncated: true };
}

export function headSelection(text: string, limit = MAX_SELECTION_CHARS): { text: string; truncated: boolean } {
	if (text.length <= limit) return { text, truncated: false };
	return { text: text.slice(0, limit), truncated: true };
}

export function selectionLineRange(
	start: { line: number; character: number },
	end: { line: number; character: number },
): { startLine: number; endLine: number } {
	const startLine = start.line + 1;
	const endLine = Math.max(startLine, end.character === 0 && end.line > start.line ? end.line : end.line + 1);
	return { startLine, endLine };
}

export function selectionContextItem(info: {
	path: string;
	startLine: number;
	endLine: number;
	language?: string;
	text: string;
}): SelectionContextItem {
	const text = headSelection(info.text);
	return {
		kind: "selection",
		path: info.path,
		startLine: info.startLine,
		endLine: info.endLine,
		...(info.language ? { language: info.language } : {}),
		text: text.text,
		truncated: text.truncated,
	};
}

export function commentContextItem(info: {
	path: string;
	startLine: number;
	endLine: number;
	language?: string;
	text: string;
	comment: string;
}): CommentContextItem {
	const text = headSelection(info.text);
	return {
		kind: "comment",
		path: info.path,
		startLine: info.startLine,
		endLine: info.endLine,
		...(info.language ? { language: info.language } : {}),
		text: text.text,
		comment: info.comment,
		truncated: text.truncated,
	};
}

export function terminalContextItem(info: {
	name: string;
	cwd?: string;
	command?: string;
	exitCode?: number | null;
	output?: string;
	running?: boolean;
	source?: "selection" | "output";
	truncated?: boolean;
}): TerminalContextItem {
	const output = tailOutput(info.output ?? "");
	return {
		kind: "terminal",
		name: info.name,
		...(info.cwd ? { cwd: info.cwd } : {}),
		...(info.command ? { command: info.command } : {}),
		exitCode: info.exitCode ?? null,
		output: output.text,
		running: info.running === true,
		source: info.source === "selection" ? "selection" : "output",
		truncated: info.truncated === true || output.truncated,
	};
}
