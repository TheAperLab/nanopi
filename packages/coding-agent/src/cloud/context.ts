/**
 * `/context` for cloud chats.
 *
 * The local command reads the system prompt, tool definitions, and session
 * entries to attribute the context window. A cloud chat only receives per-turn
 * token usage from the host (AHP `Turn.usage` / `chat/usage`) and the context
 * limits advertised in the model catalog. This report shows those numbers and
 * states plainly that the per-part breakdown is local-only.
 */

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
