import { t } from "@/lib/i18n";
import "@/lib/plugin-i18n";

/**
 * A queued piece of editor or terminal context that will ride with the next
 * chat message. The daemon's /chat wire only takes a message string and
 * images, so these items are rendered into the prompt on send instead of
 * becoming a new request field.
 */
export interface SelectionContextItem {
	id: string;
	kind: "selection";
	path: string;
	startLine: number;
	endLine: number;
	language?: string;
	text: string;
	truncated?: boolean;
}

export interface TerminalContextItem {
	id: string;
	kind: "terminal";
	name: string;
	cwd?: string;
	command?: string;
	exitCode?: number | null;
	output: string;
	running?: boolean;
	/** A selected region of the terminal, or the last execution's output. */
	source?: "selection" | "output";
	truncated?: boolean;
}

export interface CommentContextItem {
	id: string;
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
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type ContextItemDraft = DistributiveOmit<ContextItem, "id">;
export type IncomingContextItem = DistributiveOmit<ContextItem, "id"> & { id?: string };

export const MAX_TERMINAL_OUTPUT_CHARS = 8_000;
export const MAX_SELECTION_CHARS = 60_000;

let nextId = 0;

export function newContextId(): string {
	nextId += 1;
	return `context-${Date.now().toString(36)}-${nextId}`;
}

export function lineRangeLabel(startLine: number, endLine: number): string {
	return startLine === endLine ? `${startLine}` : `${startLine}-${endLine}`;
}

/** Keep the newest characters of a terminal log, which is where failures are. */
export function tailOf(text: string, limit = MAX_TERMINAL_OUTPUT_CHARS): { text: string; truncated: boolean } {
	if (text.length <= limit) return { text, truncated: false };
	return { text: text.slice(text.length - limit), truncated: true };
}

export function headOf(text: string, limit = MAX_SELECTION_CHARS): { text: string; truncated: boolean } {
	if (text.length <= limit) return { text, truncated: false };
	return { text: text.slice(0, limit), truncated: true };
}

/** At least four backticks so quoted code or Markdown cannot close the fence. */
export function fenceFor(text: string): string {
	let longest = 0;
	for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
	return "`".repeat(Math.max(4, longest + 1));
}

export function normalizeContextItem(value: unknown, id = newContextId()): ContextItem | undefined {
	if (!value || typeof value !== "object") return undefined;
	const raw = value as Record<string, unknown>;
	const kind = raw.kind;
	if (kind === "selection" && typeof raw.path === "string" && typeof raw.text === "string") {
		const startLine = lineNumber(raw.startLine);
		const endLine = lineNumber(raw.endLine);
		if (startLine === undefined || endLine === undefined) return undefined;
		const text = headOf(raw.text);
		return {
			id: typeof raw.id === "string" && raw.id ? raw.id : id,
			kind: "selection",
			path: raw.path,
			startLine,
			endLine,
			...(typeof raw.language === "string" && raw.language ? { language: raw.language } : {}),
			text: text.text,
			truncated: raw.truncated === true || text.truncated,
		};
	}
	if (kind === "comment" && typeof raw.path === "string" && typeof raw.text === "string") {
		const startLine = lineNumber(raw.startLine);
		const endLine = lineNumber(raw.endLine);
		if (startLine === undefined || endLine === undefined) return undefined;
		const text = headOf(raw.text);
		return {
			id: typeof raw.id === "string" && raw.id ? raw.id : id,
			kind: "comment",
			path: raw.path,
			startLine,
			endLine,
			...(typeof raw.language === "string" && raw.language ? { language: raw.language } : {}),
			text: text.text,
			comment: typeof raw.comment === "string" ? raw.comment : "",
			truncated: raw.truncated === true || text.truncated,
		};
	}
	if (kind === "terminal" && typeof raw.name === "string") {
		const output = tailOf(typeof raw.output === "string" ? raw.output : "");
		const exitCode = typeof raw.exitCode === "number" && Number.isFinite(raw.exitCode) ? raw.exitCode : null;
		return {
			id: typeof raw.id === "string" && raw.id ? raw.id : id,
			kind: "terminal",
			name: raw.name,
			...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
			...(typeof raw.command === "string" ? { command: raw.command } : {}),
			exitCode,
			output: output.text,
			running: raw.running === true,
			source: raw.source === "selection" ? "selection" : "output",
			truncated: raw.truncated === true || output.truncated,
		};
	}
	return undefined;
}

function lineNumber(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return undefined;
	return value;
}

export function formatContextItem(item: ContextItem): string {
	if (item.kind === "selection") {
		const fence = fenceFor(item.text);
		const note = item.truncated ? ` (${t("内容过长，已截断")})` : "";
		const range = `${item.path}:${lineRangeLabel(item.startLine, item.endLine)}`;
		return `${t("选中的代码")} (${range})${note}:\n${fence}${item.language ?? ""}\n${item.text}\n${fence}`;
	}
	if (item.kind === "comment") {
		const fence = fenceFor(item.text);
		const note = item.truncated ? ` (${t("内容过长，已截断")})` : "";
		const range = `${item.path}:${lineRangeLabel(item.startLine, item.endLine)}`;
		const instruction = item.comment.trim();
		const lines = [`${t("代码批注")} (${range})${note}:`];
		if (instruction) lines.push(`${t("说明")}: ${instruction}`);
		lines.push(`${fence}${item.language ?? ""}\n${item.text}\n${fence}`);
		return lines.join("\n");
	}
	const fence = fenceFor(item.output);
	const title = item.source === "selection" ? t("终端选中内容") : t("终端输出");
	const note = item.truncated ? ` (${t("内容过长，已截断")})` : "";
	const lines = [`${title} (${item.name})${note}:`];
	if (item.cwd) lines.push(`${t("工作目录")}: ${item.cwd}`);
	if (item.command) lines.push(`${t("最后命令")}: ${item.command}`);
	if (item.exitCode !== undefined && item.exitCode !== null) lines.push(`${t("退出码")}: ${item.exitCode}`);
	else if (item.running) lines.push(`${t("退出码")}: ${t("运行中…")}`);
	lines.push(`${fence}text\n${item.output}\n${fence}`);
	return lines.join("\n");
}

/** Append queued context blocks after the user's text (and any attachments). */
export function promptWithContext(message: string, items: ContextItem[]): string {
	if (items.length === 0) return message;
	const body = items.map(formatContextItem).join("\n\n");
	const head = message.trim() ? `${message.trim()}\n\n` : "";
	return `${head}${t("附加上下文")}:\n${body}`;
}

export const TERMINAL_MENTION = /(^|\s)@terminal(?=\s|$)/i;

export function hasTerminalMention(text: string): boolean {
	return TERMINAL_MENTION.test(text);
}

/** Remove pushed @terminal tokens after their terminal has been attached. */
export function stripTerminalMention(text: string): string {
	return text.replace(/(^|\s)@terminal(?=\s|$)/gi, "$1").replace(/[ \t]{2,}/g, " ").trim();
}
