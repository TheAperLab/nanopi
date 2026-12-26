/**
 * `/context` for cloud chats.
 *
 * The local command reads the system prompt, tool definitions, and session
 * entries to attribute the context window. A cloud host may report the same
 * breakdown in its usage event; when it does, /context shows it. Otherwise the
 * host only supplies per-turn token counts, so /context falls back to the
 * prompt footprint (input plus cache read, never this turn's output) and leaves
 * the token statistics to /status.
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

/** Host-reported context info uses the latest turn that actually carried one. */
export function pickContextInfo(counted: CloudContextTotals) {
	return counted.usage?.context;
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
	const { usage, model } = counted;
	if (!usage) {
		return "No token usage reported by the cloud host yet. Context usage appears after the first finished turn.";
	}
	const info = pickContextInfo(counted);
	const lines: string[] = [];
	if (info?.currentTokens !== undefined && info.tokenLimit) {
		const percent = ((info.currentTokens / info.tokenLimit) * 100).toFixed(1);
		lines.push(`${formatTokens(info.currentTokens)} / ${formatTokens(info.tokenLimit)} tokens (${percent}%)`);
		lines.push(
			`Host context breakdown: ${formatTokens(info.systemTokens ?? 0)} system · ${formatTokens(info.conversationTokens ?? 0)} conversation · ${formatTokens(info.toolDefinitionsTokens ?? 0)} tools`,
		);
	} else {
		// The host built the prompt from the whole conversation context, so input
		// plus cache read is the closest available measure of window occupancy.
		// Output belongs to this turn, not the window; the next turn counts it as input.
		const used = usage.input + usage.cacheRead;
		const window = limits?.maxContextWindow ?? limits?.maxPromptTokens;
		if (window) {
			const percent = ((used / window) * 100).toFixed(1);
			lines.push(`${formatTokens(used)} / ${formatTokens(window)} tokens (${percent}%)`);
		} else {
			lines.push(`${formatTokens(used)} tokens used; the cloud host did not report a context window limit`);
		}
		lines.push(
			"System prompt, instructions, skills, and tool definitions are not reported by this cloud host; the window figure is input + cache read from the latest turn.",
		);
	}
	lines.push("");
	if (model) lines.push(`Model: ${model}`);
	lines.push(
		"Per-turn token statistics (input, output, cache read) are reported under /status; /context shows window occupancy only.",
	);
	return lines.join("\n");
}

/** Data for the shared /context dialog: host breakdown when present, prompt footprint otherwise. */
export function cloudContextDialogData(
	counted: CloudContextTotals,
	limits: CloudModelLimits | undefined,
): ContextDialogData {
	const { usage, model } = counted;
	if (!usage) return { used: 0, contextWindow: 0, parts: [], previews: [] };
	const info = pickContextInfo(counted);
	const fallbackWindow = limits?.maxContextWindow ?? limits?.maxPromptTokens ?? 0;
	const detail = (value: number) => `${value.toLocaleString("en-US")} tokens`;
	const modelLine = model ? `\n\nModel: ${model}` : "";
	const statusLine = "\n\nInput, output, and cache-read counts for every turn are reported under /status.";

	if (info?.currentTokens !== undefined && info.tokenLimit) {
		const parts: ContextPart[] = [
			{ label: "System", tokens: info.systemTokens ?? 0, color: "accent" },
			{ label: "Conversation", tokens: info.conversationTokens ?? 0, color: "success" },
			{ label: "Tools", tokens: info.toolDefinitionsTokens ?? 0, color: "warning" },
		];
		const unattributed = info.currentTokens - parts.reduce((total, part) => total + part.tokens, 0);
		if (unattributed > 0) parts.push({ label: "Unattributed", tokens: unattributed, color: "customMessageLabel" });
		const free = info.tokenLimit - info.currentTokens;
		if (free > 0) parts.push({ label: "Free space", tokens: free, color: "dim" });
		const previews: ContextPreview[] = [
			{
				key: "system",
				label: "System",
				title: "System tokens",
				content: `${detail(info.systemTokens ?? 0)} reported by the cloud host.${modelLine}${statusLine}`,
			},
			{
				key: "conversation",
				label: "Conversation",
				title: "Conversation tokens",
				content: `${detail(info.conversationTokens ?? 0)} reported by the cloud host.${modelLine}${statusLine}`,
			},
			{
				key: "tools",
				label: "Tools",
				title: "Tool definition tokens",
				content: `${detail(info.toolDefinitionsTokens ?? 0)} reported by the cloud host.${modelLine}${statusLine}`,
			},
		];
		if (unattributed > 0) {
			previews.push({
				key: "unattributed",
				label: "Unattributed",
				title: "Unattributed tokens",
				content: `${detail(unattributed)} included in the host's total without a category.${modelLine}${statusLine}`,
			});
		}
		return { used: info.currentTokens, contextWindow: info.tokenLimit, parts, previews };
	}

	// No host breakdown: one row for the prompt footprint (input + cache read,
	// never this turn's output), one for free space. Token kinds belong to /status.
	const used = usage.input + usage.cacheRead;
	const parts: ContextPart[] = [{ label: "Prompt", tokens: used, color: "accent" }];
	if (fallbackWindow > 0) {
		parts.push({ label: "Free space", tokens: Math.max(0, fallbackWindow - used), color: "dim" });
	}
	const previews: ContextPreview[] = [
		{
			key: "prompt",
			label: "Prompt",
			title: "Prompt tokens",
			content: `${detail(used)} from the latest turn (input + cache read). Output is generated this turn and is not window occupancy.${modelLine}${statusLine}`,
		},
	];
	return { used, contextWindow: fallbackWindow, parts, previews };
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
