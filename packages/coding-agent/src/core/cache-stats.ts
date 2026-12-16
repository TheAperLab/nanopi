import type { AssistantMessage, CacheChangeReason, CacheTelemetry, Usage } from "@nanopi/pi-ai";
import type { SessionEntry } from "./session-store.ts";
import {
	addUsageToTotals,
	cacheUnknownTokens,
	createUsageTotals,
	getSessionEntryUsage,
	hasReportedCache,
	type UsageTotals,
} from "./usage-totals.ts";

/**
 * Prompt-cache TTL: idle gaps longer than this are worth mentioning as the
 * likely cause of a miss. Anthropic's default cache TTL is 5 minutes.
 */
export const CACHE_TTL_MS = 5 * 60 * 1000;

/** Per-turn misses at or below this are cache breakpoint granularity noise. */
const NOISE_FLOOR_TOKENS = 1024;

/** A counted cache miss on a single assistant message. */
export interface CacheMiss {
	/** Prompt tokens that were in the previous turn's prompt but not read from cache. */
	missedTokens: number;
	/** Extra dollars paid vs. a full cache hit; 0 when pricing is unknown. */
	missedCost: number;
	/** Milliseconds since the previous request (which last refreshed the cache). */
	idleMs: number;
	/** True when the model changed relative to the previous request. */
	modelChanged: boolean;
}

export interface CacheWasteTotals {
	missedTokens: number;
	missedCost: number;
	/** Number of counted misses. Only the legacy scan applies a noise floor. */
	missCount: number;
}

/** Minimal pricing lookup, satisfied by ModelRuntime. Cost is $/million tokens. */
export interface ModelPriceSource {
	getModel(provider: string, modelId: string): { cost: { cacheRead: number } } | undefined;
}

/** The last request seen by the scan; everything in its prompt should be cached. */
interface PreviousRequest {
	promptTokens: number;
	modelKey: string;
	timestamp: number;
	/**
	 * Sticky: some earlier request in this scan segment reported cache activity.
	 * Distinguishes a total miss on a cache-read-only provider (OpenAI-style,
	 * writes unreported) from a provider that never reports caching at all.
	 */
	reportedCache: boolean;
}

/**
 * Compute the cache miss for one assistant message relative to the previous
 * request. Returns undefined when nothing is counted: first turn, after a
 * reset, no cache activity ever reported (provider without cache support), or
 * miss below the noise floor.
 */
function detectMiss(
	prev: PreviousRequest | undefined,
	message: AssistantMessage,
	models: ModelPriceSource,
): CacheMiss | undefined {
	const usage = message.usage;
	const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	// A zero-cache turn only counts when cache activity was reported before:
	// on cache-read-only providers that is a total miss, while on providers
	// that never report caching it means nothing.
	if (!prev || promptTokens <= 0 || (usage.cacheRead + usage.cacheWrite === 0 && !prev.reportedCache)) {
		return undefined;
	}

	const missedTokens = Math.min(prev.promptTokens, promptTokens) - usage.cacheRead;
	if (missedTokens <= NOISE_FLOOR_TOKENS) return undefined;

	// Extra cost = missed tokens billed at the actual paid rate (input/cacheWrite,
	// incl. write premium) instead of the cache-read rate. Missed tokens can only
	// land in the input or cacheWrite buckets, so the paid rate comes straight
	// from this message's own cost breakdown.
	const paidTokens = usage.input + usage.cacheWrite;
	const paidPerToken = paidTokens > 0 ? (usage.cost.input + usage.cost.cacheWrite) / paidTokens : 0;
	const readPerToken =
		usage.cacheRead > 0
			? usage.cost.cacheRead / usage.cacheRead
			: (models.getModel(message.provider, message.model)?.cost.cacheRead ?? 0) / 1_000_000;

	return {
		missedTokens,
		missedCost: missedTokens * Math.max(0, paidPerToken - readPerToken),
		idleMs: Math.max(0, message.timestamp - prev.timestamp),
		modelChanged: servedModelKey(message) !== prev.modelKey,
	};
}

/**
 * The model that served the request. Cache entries belong to it, and cache-warm usage
 * entries record it, so configured and served IDs spelled differently (e.g.
 * "claude-opus-5.5" vs "claude-opus-5-5") do not read as a model switch.
 */
function servedModelKey(message: AssistantMessage): string {
	return `${message.provider}/${message.responseModel ?? message.model}`;
}

function asPreviousRequest(message: AssistantMessage, reportedCache: boolean): PreviousRequest | undefined {
	const usage = message.usage;
	const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	if (promptTokens <= 0) return undefined;
	return {
		promptTokens,
		modelKey: servedModelKey(message),
		timestamp: message.timestamp,
		reportedCache: reportedCache || usage.cacheRead + usage.cacheWrite > 0,
	};
}

function scan(
	entries: SessionEntry[],
	models: ModelPriceSource,
): { prev: PreviousRequest | undefined; totals: CacheWasteTotals; misses: Map<AssistantMessage, CacheMiss> } {
	let prev: PreviousRequest | undefined;
	const totals: CacheWasteTotals = { missedTokens: 0, missedCost: 0, missCount: 0 };
	const misses = new Map<AssistantMessage, CacheMiss>();

	for (const entry of entries) {
		if (entry.type === "compaction" || entry.type === "branch_summary") {
			// The context legitimately changed; the next turn's prompt is new content,
			// not re-billed content. Model switches are NOT exempt: they re-bill the
			// full prompt and should be counted.
			prev = undefined;
			continue;
		}
		if (entry.type === "usage" && entry.kind === "cache_warm") {
			const promptTokens = entry.usage.input + entry.usage.cacheRead + entry.usage.cacheWrite;
			if (promptTokens > 0) {
				prev = {
					promptTokens,
					modelKey: `${entry.provider}/${entry.model}`,
					timestamp: Date.parse(entry.timestamp),
					reportedCache: true,
				};
			}
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			const miss = detectMiss(prev, entry.message, models);
			if (miss) {
				totals.missedTokens += miss.missedTokens;
				totals.missedCost += miss.missedCost;
				totals.missCount += 1;
				misses.set(entry.message, miss);
			}
			prev = asPreviousRequest(entry.message, prev?.reportedCache ?? false) ?? prev;
		}
	}
	return { prev, totals, misses };
}

/**
 * Cumulative cache waste across a session: prompt tokens that should have been
 * cache reads (they were in the previous turn's prompt) but were re-billed.
 */
export function computeCacheWaste(entries: SessionEntry[], models: ModelPriceSource): CacheWasteTotals {
	return scan(entries, models).totals;
}

/**
 * All counted cache misses across a session, keyed by the assistant message
 * (by reference) that paid for them. Used to re-derive transcript notices when
 * rebuilding the chat from entries (resume, post-compaction rebuild).
 */
export function collectCacheMisses(
	entries: SessionEntry[],
	models: ModelPriceSource,
): Map<AssistantMessage, CacheMiss> {
	return scan(entries, models).misses;
}

/**
 * Detect a cache miss on a just-completed assistant message.
 * `entries` must not yet contain `message` (message_end fires before persistence).
 */
export function detectCacheMiss(
	entries: SessionEntry[],
	message: AssistantMessage,
	models: ModelPriceSource,
): CacheMiss | undefined {
	return detectMiss(scan(entries, models).prev, message, models);
}

export interface DiagnosedCacheMiss extends CacheMiss {
	reason: CacheChangeReason;
	/** False when the historical cost differential cannot be computed. */
	priced: boolean;
}

/**
 * Estimate client-caused waste. The caller must resolve `usage.cache.previousEntryId`
 * to an earlier assistant request in the same file, not the closest entry on the path.
 */
export function estimateCacheMiss(usage: Usage, previous?: Usage): DiagnosedCacheMiss | undefined {
	const past = previous?.cache;
	const cache = usage.cache;
	if (!previous || past?.version !== 1 || cache?.version !== 1 || !cache.previousEntryId) return undefined;
	const reason = cache.primaryReason;
	const previousCachedTokens = previous.cacheRead + previous.cacheWrite;
	if (
		(reason !== "system_changed" && reason !== "tools_changed" && reason !== "body_rewrite") ||
		cache.expected !== false ||
		cache.coldStart ||
		cache.modelKey !== past.modelKey ||
		cache.thinkingLevel !== past.thinkingLevel ||
		cache.cacheRetention !== past.cacheRetention ||
		cache.cacheRetention === "none" ||
		!cache.scopeHash ||
		cache.scopeHash !== past.scopeHash ||
		!hasReportedCache(usage) ||
		!hasReportedCache(previous) ||
		cacheUnknownTokens(usage) !== 0 ||
		cacheUnknownTokens(previous) !== 0 ||
		!(previousCachedTokens > 0) ||
		!(cache.carriedMessages > 0) ||
		past.bodyMessages === 0
	) {
		return undefined;
	}

	const paidTokens = usage.input + usage.cacheWrite;
	// Neither prompt growth nor input that was never observed in the cache proves lost reuse.
	const missedTokens = Math.max(0, Math.min(previousCachedTokens, paidTokens + usage.cacheRead) - usage.cacheRead);
	if (!(missedTokens > 0)) return undefined;

	// The stored write cost already includes any 1h premium. The pricing
	// snapshot holds the effective tier, so today's catalog is never consulted.
	const paidPerToken = (usage.cost.input + usage.cost.cacheWrite) / paidTokens;
	const readPerToken =
		usage.cacheRead > 0
			? usage.cost.cacheRead / usage.cacheRead
			: (usage.pricing?.rates.cacheRead ?? Number.NaN) / 1_000_000;
	const priced =
		Number.isFinite(paidPerToken) && paidPerToken >= 0 && Number.isFinite(readPerToken) && readPerToken >= 0;
	const elapsed =
		cache.requestStartedAt !== undefined && past.requestStartedAt !== undefined
			? cache.requestStartedAt - past.requestStartedAt
			: 0;
	return {
		reason,
		missedTokens,
		missedCost: priced ? missedTokens * Math.max(0, paidPerToken - readPerToken) : 0,
		priced,
		idleMs: Math.max(0, cache.idleMs ?? elapsed),
		modelChanged: false,
	};
}

type CacheReasonStats = {
	turns: number;
	missedTokens: number;
	missedCost: number;
	expectedTurns: number;
	unpricedMissedTokens?: number;
};

export interface CacheStats extends UsageTotals, CacheWasteTotals {
	/** Telemetry observations (including `none`) and legacy entries with prompt usage. */
	observedRequests: number;
	reasonCounts: Partial<Record<CacheChangeReason, number>>;
	perReason: Partial<Record<CacheChangeReason, CacheReasonStats>>;
	/** Cold and non-cold prompt/read counters are for assistant requests with telemetry. */
	coldStartKnownPrompt: number;
	coldStartCacheRead: number;
	warmKnownPrompt: number;
	warmCacheRead: number;
	/** Tokens estimated re-billed for which there is no historical cache-read rate. */
	unpricedMissedTokens: number;
	/** Number of assistant requests with changed leading system text or tools. */
	prefixChanges: number;
	/** Billed costs of compaction and branch summaries, also included in `cost`. */
	summaryCost: number;
	compactions: number;
}

export function createCacheStats(): CacheStats {
	return {
		...createUsageTotals(),
		missedTokens: 0,
		missedCost: 0,
		missCount: 0,
		observedRequests: 0,
		reasonCounts: {},
		perReason: {},
		coldStartKnownPrompt: 0,
		coldStartCacheRead: 0,
		warmKnownPrompt: 0,
		warmCacheRead: 0,
		unpricedMissedTokens: 0,
		prefixChanges: 0,
		summaryCost: 0,
		compactions: 0,
	};
}

export function getWarmHitRate(stats: CacheStats): number | undefined {
	return stats.warmKnownPrompt > 0 ? stats.warmCacheRead / stats.warmKnownPrompt : undefined;
}

export function formatCacheWasteCost({
	missedCost,
	missedTokens,
	unpricedMissedTokens = 0,
}: {
	missedCost: number;
	missedTokens: number;
	unpricedMissedTokens?: number;
}): string {
	if (unpricedMissedTokens === 0) return `$${missedCost.toFixed(3)}`;
	return unpricedMissedTokens >= missedTokens ? "cost unavailable" : `$${missedCost.toFixed(3)} + unpriced tokens`;
}

function getReasonStats(stats: CacheStats, reason: CacheChangeReason): CacheReasonStats {
	stats.perReason[reason] ??= { turns: 0, missedTokens: 0, missedCost: 0, expectedTurns: 0 };
	return stats.perReason[reason];
}

/** Add the already-attributed totals in `source` to `target`, without sharing reason buckets. */
export function mergeCacheStats(target: CacheStats, source: CacheStats): CacheStats {
	target.input += source.input;
	target.output += source.output;
	target.cacheRead += source.cacheRead;
	target.cacheWrite += source.cacheWrite;
	target.cacheUnknown += source.cacheUnknown;
	target.cost += source.cost;
	target.missedTokens += source.missedTokens;
	target.missedCost += source.missedCost;
	target.missCount += source.missCount;
	target.observedRequests += source.observedRequests;
	target.coldStartKnownPrompt += source.coldStartKnownPrompt;
	target.coldStartCacheRead += source.coldStartCacheRead;
	target.warmKnownPrompt += source.warmKnownPrompt;
	target.warmCacheRead += source.warmCacheRead;
	target.unpricedMissedTokens += source.unpricedMissedTokens;
	target.prefixChanges += source.prefixChanges;
	target.summaryCost += source.summaryCost;
	target.compactions += source.compactions;
	for (const reason of Object.keys(source.perReason) as CacheChangeReason[]) {
		const added = source.perReason[reason];
		if (!added) continue;
		const bucket = getReasonStats(target, reason);
		bucket.turns += added.turns;
		bucket.missedTokens += added.missedTokens;
		bucket.missedCost += added.missedCost;
		bucket.expectedTurns += added.expectedTurns;
		if (added.unpricedMissedTokens) {
			bucket.unpricedMissedTokens = (bucket.unpricedMissedTokens ?? 0) + added.unpricedMissedTokens;
		}
		target.reasonCounts[reason] = bucket.turns;
	}
	return target;
}

const recordedReasons = new Set<CacheChangeReason>([
	"cold_start",
	"unknown_split",
	"context_reset",
	"system_changed",
	"tools_changed",
	"body_rewrite",
	"model_changed",
	"thinking_changed",
	"retention_changed",
	"cache_expired",
	"provider_unattributed",
	"legacy_unattributed",
]);

function recordObservation(
	stats: CacheStats,
	reason: CacheChangeReason,
	expected: boolean,
	miss?: DiagnosedCacheMiss,
): void {
	stats.observedRequests++;
	// Imported session files can supply arbitrary reason strings; never render them as terminal text.
	if (!recordedReasons.has(reason)) return;
	const bucket = getReasonStats(stats, reason);
	bucket.turns++;
	if (expected) bucket.expectedTurns++;
	stats.reasonCounts[reason] = bucket.turns;
	if (miss) {
		bucket.missedTokens += miss.missedTokens;
		bucket.missedCost += miss.missedCost;
		stats.missedTokens += miss.missedTokens;
		stats.missedCost += miss.missedCost;
		stats.missCount++;
		if (!miss.priced) {
			bucket.unpricedMissedTokens = (bucket.unpricedMissedTokens ?? 0) + miss.missedTokens;
			stats.unpricedMissedTokens += miss.missedTokens;
		}
	}
}

function addEntryToCacheStats(
	stats: CacheStats,
	entry: SessionEntry,
	usage: Usage | undefined,
	miss: DiagnosedCacheMiss | undefined,
): void {
	const summary = entry.type === "compaction" || entry.type === "branch_summary";
	if (entry.type === "compaction") stats.compactions++;
	if (usage) {
		addUsageToTotals(stats, usage);
		if (summary) stats.summaryCost += usage.cost.total;
	}

	if (summary && entry.details && typeof entry.details === "object" && "cacheAttempts" in entry.details) {
		const attempts = entry.details.cacheAttempts;
		if (Array.isArray(attempts)) {
			let observed = false;
			for (const attempt of attempts as CacheTelemetry[]) {
				if (attempt?.version !== 1) continue;
				recordObservation(stats, attempt.primaryReason, attempt.expected);
				observed = true;
			}
			// The attempts explain the merged usage; they do not bill it again.
			if (observed) return;
		}
	}

	if (!usage) return;
	const cache = usage.cache;
	const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
	if (cache?.version !== 1) {
		if (prompt > 0) recordObservation(stats, "legacy_unattributed", false);
		return;
	}

	recordObservation(stats, cache.primaryReason, cache.expected, miss);
	if (entry.type === "message" && entry.message.role === "assistant") {
		if (
			Array.isArray(cache.reasons) &&
			(cache.reasons.includes("system_changed") || cache.reasons.includes("tools_changed"))
		) {
			stats.prefixChanges++;
		}
		const knownPrompt = prompt - cacheUnknownTokens(usage);
		if (cache.coldStart) {
			stats.coldStartKnownPrompt += knownPrompt;
			stats.coldStartCacheRead += usage.cacheRead;
		} else {
			stats.warmKnownPrompt += knownPrompt;
			stats.warmCacheRead += usage.cacheRead;
		}
	}
}

/** One chronological fold per session file. Attribution never infers a predecessor. */
export class CacheStatsFold {
	readonly totals = createCacheStats();
	private readonly assistants = new Map<string, Usage>();

	/** Optionally file this entry in a second bucket, using the same resolved miss. */
	add(entry: SessionEntry, bucketForTimestamp?: (timestamp: string) => CacheStats | undefined): void {
		const usage = getSessionEntryUsage(entry);
		if (!usage && entry.type !== "compaction" && entry.type !== "branch_summary") return;

		let miss: DiagnosedCacheMiss | undefined;
		if (entry.type === "message" && entry.message.role === "assistant" && usage?.cache?.version === 1) {
			const previousId = usage.cache.previousEntryId;
			if (previousId && previousId !== entry.id) miss = estimateCacheMiss(usage, this.assistants.get(previousId));
			this.assistants.set(entry.id, usage);
		}
		addEntryToCacheStats(this.totals, entry, usage, miss);
		const bucket = bucketForTimestamp?.(entry.timestamp);
		if (bucket) addEntryToCacheStats(bucket, entry, usage, miss);
	}
}

/** Fold all branches in file order, rather than just the active branch. */
export function computeCacheStats(entries: readonly SessionEntry[]): CacheStats {
	const fold = new CacheStatsFold();
	for (const entry of entries) fold.add(entry);
	return fold.totals;
}

export class CacheStatsIndex {
	private entries: SessionEntry[] = [];
	private fold = new CacheStatsFold();

	/** Extend a shared prefix without re-folding it. A changed prefix invalidates the fold. */
	refresh(entries: readonly SessionEntry[]): CacheStats {
		// SessionManager snapshots share entry objects. Compare the prefix, not just
		// the leaf id: a reloaded path can keep the same ids and replace old records.
		if (entries.length < this.entries.length || this.entries.some((entry, index) => entry !== entries[index])) {
			this.entries = [];
			this.fold = new CacheStatsFold();
		}
		for (let i = this.entries.length; i < entries.length; i++) {
			this.fold.add(entries[i]);
			this.entries.push(entries[i]);
		}
		return mergeCacheStats(createCacheStats(), this.fold.totals);
	}
}
