import type { Usage } from "@nanopi/pi-ai";
import type { SessionEntry } from "./session-manager.ts";

export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheUnknown: number;
	/** Recorded `usage.cost.total`, not today's catalog price. */
	cost: number;
}

export function createUsageTotals(): UsageTotals {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cacheUnknown: 0,
		cost: 0,
	};
}

export function hasReportedCache(usage: Usage): boolean {
	// Legacy zeroes did not distinguish a reported miss from a missing cache split.
	return usage.cacheReported ?? usage.cacheRead + usage.cacheWrite > 0;
}

export function cacheUnknownTokens(usage: Usage): number {
	return usage.cacheUnknown ?? (hasReportedCache(usage) ? 0 : usage.input);
}

/**
 * Whether the response reported a zero cache read (or the endpoint contract makes
 * an absent count authoritative). A reported write with no read count still leaves
 * input unknown; only `cacheReported === true` with no unknown tokens proves a
 * deliberate zero read.
 */
export function hasKnownZeroCacheRead(usage: Usage): boolean {
	return hasReportedCache(usage) && cacheUnknownTokens(usage) === 0 && usage.cacheRead === 0;
}

export function getKnownPromptTokens(totals: UsageTotals): number {
	return totals.input + totals.cacheRead + totals.cacheWrite - totals.cacheUnknown;
}

export function addUsageToTotals(totals: UsageTotals, usage: Usage): void {
	totals.input += usage.input;
	totals.output += usage.output;
	totals.cacheRead += usage.cacheRead;
	totals.cacheWrite += usage.cacheWrite;
	totals.cacheUnknown += cacheUnknownTokens(usage);
	totals.cost += usage.cost.total;
}

/** Billed usage is entry metadata; reading it must not hydrate a cold message body. */
export function getSessionEntryUsage(entry: SessionEntry): Usage | undefined {
	if (entry.type === "usage" || entry.type === "branch_summary" || entry.type === "compaction") return entry.usage;
	if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) {
		return entry.message.usage;
	}
	return undefined;
}

/** Sum of two usages. Keep the known token splits, not the per-request cache diagnostics. */
export function combineUsage(first: Usage, second: Usage): Usage {
	// Two usages from different price snapshots cannot share one snapshot: keep
	// the first (the base response) and let the caller treat the merge as one
	// billed response at that price, which is how the usage already got folded.
	const pricing = first.pricing ?? second.pricing;
	return {
		input: first.input + second.input,
		output: first.output + second.output,
		cacheRead: first.cacheRead + second.cacheRead,
		cacheWrite: first.cacheWrite + second.cacheWrite,
		cacheUnknown: cacheUnknownTokens(first) + cacheUnknownTokens(second),
		cacheReported: hasReportedCache(first) && hasReportedCache(second),
		...(pricing ? { pricing } : {}),
		...(first.cacheWrite1h !== undefined || second.cacheWrite1h !== undefined
			? { cacheWrite1h: (first.cacheWrite1h ?? 0) + (second.cacheWrite1h ?? 0) }
			: {}),
		...(first.reasoning !== undefined || second.reasoning !== undefined
			? { reasoning: (first.reasoning ?? 0) + (second.reasoning ?? 0) }
			: {}),
		...(first.imageOutput !== undefined || second.imageOutput !== undefined
			? { imageOutput: (first.imageOutput ?? 0) + (second.imageOutput ?? 0) }
			: {}),
		totalTokens: first.totalTokens + second.totalTokens,
		cost: {
			input: first.cost.input + second.cost.input,
			output: first.cost.output + second.cost.output,
			cacheRead: first.cost.cacheRead + second.cost.cacheRead,
			cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
			total: first.cost.total + second.cost.total,
		},
	};
}

export interface UsageCostBreakdownEntry {
	key: string;
	cost: number;
	tokens: number;
}

/** Group model-attributed usage by model and all other usage into a separate bucket. */
export function getUsageCostBreakdown(entries: SessionEntry[]): UsageCostBreakdownEntry[] {
	const totalsByKey = new Map<string, UsageTotals>();

	for (const entry of entries) {
		let key: string | undefined;
		let usage: Usage | undefined;
		if (entry.type === "message" && entry.message.role === "assistant") {
			key = `${entry.message.provider}/${entry.message.responseModel ?? entry.message.model}`;
			usage = entry.message.usage;
		} else if (entry.type === "usage") {
			key = `${entry.provider}/${entry.model}`;
			usage = entry.usage;
		} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
			key = "Tools/summaries";
			usage = entry.message.usage;
		} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
			key = "Tools/summaries";
			usage = entry.usage;
		}
		if (!key || !usage) continue;

		let totals = totalsByKey.get(key);
		if (!totals) {
			totals = createUsageTotals();
			totalsByKey.set(key, totals);
		}
		addUsageToTotals(totals, usage);
	}

	return Array.from(totalsByKey, ([key, totals]) => ({
		key,
		cost: totals.cost,
		tokens: totals.input + totals.output + totals.cacheRead + totals.cacheWrite,
	}))
		.filter((entry) => entry.cost > 0 || entry.tokens > 0)
		.sort((a, b) => b.cost - a.cost);
}
