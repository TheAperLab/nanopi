/**
 * `/context` for cloud chats.
 *
 * The local command reads the system prompt, tool definitions, and session
 * entries to attribute the context window. A cloud chat only receives per-turn
 * token usage from the host (AHP `Turn.usage` / `chat/usage`) and the context
 * limits advertised in the model catalog. This report shows those numbers and
 * states plainly that the per-part breakdown is local-only.
 */

import type { TUI } from "@nanopi/pi-tui";
import type { KeybindingsManager } from "../core/keybindings.ts";
import type { Theme } from "../modes/interactive/theme/theme.ts";
import {
	type ContextDialogData,
	type ContextPart,
	type ContextPreview,
	showContextDialog,
} from "../modules/builtin-commands/context-dialog.ts";
import type { CloudModelLimits, CloudTurn, CloudTurnUsage } from "./chat.ts";

export interface CloudContextTotals {
	turns: number;
	usage?: CloudTurnUsage;
	model?: string;
	totals: { input: number; output: number; cacheRead: number };
}

export function countCloudContext(turns: ReadonlyMap<string, CloudTurn>): CloudContextTotals {
	let usage: CloudTurnUsage | undefined;
	let model: string | undefined;
	const totals = { input: 0, output: 0, cacheRead: 0 };
	let reported = 0;
	for (const turn of turns.values()) {
		if (!turn.usage) continue;
		reported++;
		totals.input += turn.usage.input;
		totals.output += turn.usage.output;
		totals.cacheRead += turn.usage.cacheRead;
		usage = turn.usage;
		model = turn.usage.model || turn.model;
	}
	return { turns: reported, usage, model, totals };
}

function formatTokens(tokens: number): string {
	if (tokens < 1_000) return String(tokens);
	if (tokens < 100_000) return `${(tokens / 1_000).toFixed(1)}k`;
	return `${Math.round(tokens / 1_000)}k`;
}

/**
 * Limits for the model that produced the latest turn. A turn started under
 * `auto` names the routed model, so when the host advertises a single entry
 * that entry is the only window it can report.
 */
export function pickModelLimits(
	limits: ReadonlyMap<string, CloudModelLimits>,
	model: string | undefined,
): CloudModelLimits | undefined {
	const exact = model ? limits.get(model) : undefined;
	if (exact) return exact;
	return limits.size === 1 ? limits.values().next().value : undefined;
}

export function formatCloudContextReport(counted: CloudContextTotals, limits: CloudModelLimits | undefined): string {
	const { turns, usage, totals, model } = counted;
	if (!usage) {
		return "No token usage reported by the cloud host yet. Context usage appears after the first finished turn.";
	}
	// The latest turn's prompt footprint: the host built it from the whole
	// conversation context, so it is the number to compare with the window. Cache
	// hits are reported apart from input, the same split nanopi's own Usage uses,
	// so they have to be added back or a mostly cached prompt reads as near-empty.
	const used = usage.input + usage.cacheRead;
	// Match the local /context headline: the hosted model's context window is the
	// denominator; the prompt allowance is the fallback when the host omits it.
	const window = limits?.maxContextWindow ?? limits?.maxPromptTokens;
	const lines: string[] = [];
	if (window) {
		const percent = ((used / window) * 100).toFixed(1);
		lines.push(`${formatTokens(used)} / ${formatTokens(window)} tokens (${percent}%)`);
	} else {
		lines.push(`${formatTokens(used)} tokens used; the cloud host did not report a context window limit`);
	}
	lines.push("");
	const promptDetail =
		usage.cacheRead > 0
			? ` (${formatTokens(usage.input)} input + ${formatTokens(usage.cacheRead)} cache read)`
			: ` (${formatTokens(usage.input)} input)`;
	lines.push(`Last turn: ${formatTokens(used)} prompt${promptDetail} · ${formatTokens(usage.output)} output`);
	if (model) lines.push(`Model: ${model}`);
	lines.push(
		`Session turns with usage: ${turns} · total ${formatTokens(totals.input)} input · ${formatTokens(totals.output)} output${
			totals.cacheRead > 0 ? ` · ${formatTokens(totals.cacheRead)} cache read` : ""
		}`,
	);
	lines.push("");
	lines.push(
		"System prompt, instructions, skills, and tool definitions are not reported by cloud sessions; only the local /context can break those down.",
	);
	return lines.join("\n");
}

/**
 * Data for the shared /context dialog. The host reports prompt and output
 * tokens but not the system prompt or tool definitions, so the part rows show
 * the three token kinds the host actually measured plus free space.
 */
export function cloudContextDialogData(
	counted: CloudContextTotals,
	limits: CloudModelLimits | undefined,
): ContextDialogData {
	const { usage, totals, model } = counted;
	if (!usage) return { used: 0, contextWindow: 0, parts: [], previews: [] };
	const contextWindow = limits?.maxContextWindow ?? limits?.maxPromptTokens ?? 0;
	const used = usage.input + usage.cacheRead + usage.output;
	const parts: ContextPart[] = [
		{ label: "Input", tokens: usage.input, color: "accent" },
		{ label: "Cache read", tokens: usage.cacheRead, color: "success" },
		{ label: "Output", tokens: usage.output, color: "warning" },
	];
	if (contextWindow > 0) {
		parts.push({ label: "Free space", tokens: Math.max(0, contextWindow - used), color: "dim" });
	}
	const detail = (value: number) => `${value.toLocaleString("en-US")} tokens`;
	const modelLine = model ? `\n\nModel: ${model}` : "";
	const sessionLine = `\n\nSession: ${totals.input.toLocaleString("en-US")} input · ${totals.output.toLocaleString("en-US")} output · ${totals.cacheRead.toLocaleString("en-US")} cache read across ${counted.turns} turn${counted.turns === 1 ? "" : "s"}`;
	const localOnly =
		"\n\nSystem prompt, instructions, skills, memory, and tool definitions exist only in the host; the local /context breakdown is unavailable here.";
	const previews: ContextPreview[] = [
		{
			key: "input",
			label: "Input",
			title: "Input tokens",
			content: `${detail(usage.input)} of uncached prompt from the latest turn.${modelLine}${sessionLine}${localOnly}`,
		},
		{
			key: "cacheRead",
			label: "Cache read",
			title: "Cache read tokens",
			content: `${detail(usage.cacheRead)} of cached prompt from the latest turn.${modelLine}${sessionLine}${localOnly}`,
		},
		{
			key: "output",
			label: "Output",
			title: "Output tokens",
			content: `${detail(usage.output)} generated by the latest turn.${modelLine}${sessionLine}${localOnly}`,
		},
	];
	return { used, contextWindow, parts, previews };
}

/** Reuse the local /context dialog for a cloud chat from a bare TUI host. */
export async function showCloudContextDialog(
	ui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	signal: AbortSignal,
	counted: CloudContextTotals,
	limits: CloudModelLimits | undefined,
): Promise<void> {
	await showContextDialog({ tui: ui, theme, keybindings, signal }, cloudContextDialogData(counted, limits));
}
