import { type CacheChangeReason, type CacheTelemetry, calculateCost, type Model, type Usage } from "@nanopi/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { CacheStatsIndex, computeCacheStats, estimateCacheMiss, getWarmHitRate } from "../src/core/cache-stats.ts";
import type { SessionEntry, SessionMessageEntry } from "../src/core/session-store.ts";
import { combineUsage, getKnownPromptTokens, hasKnownZeroCacheRead } from "../src/core/usage-totals.ts";

function telemetry(primaryReason: CacheChangeReason = "none", overrides: Partial<CacheTelemetry> = {}): CacheTelemetry {
	return {
		version: 1,
		prefixHash: "prefix",
		systemHash: "system",
		toolsHash: "tools",
		toolSchemaTokens: 100,
		bodyHash: "body",
		bodyMessages: 2,
		carriedMessages: 1,
		bodyChanged: primaryReason === "body_rewrite",
		modelKey: "test/model",
		thinkingLevel: "off",
		cacheRetention: "short",
		scopeHash: "scope",
		reasons: primaryReason === "none" ? [] : [primaryReason],
		primaryReason,
		expected: primaryReason === "cold_start" || primaryReason === "context_reset",
		coldStart: primaryReason === "cold_start",
		modelChanged: primaryReason === "model_changed",
		cacheReported: true,
		...overrides,
	};
}

function usage(overrides: Partial<Usage> = {}): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cacheReported: true,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...overrides,
	};
}

describe("known zero cache reads", () => {
	it("separates a reported zero read from a write-only proxy response", () => {
		expect(hasKnownZeroCacheRead(usage({ input: 0, cacheReported: true, cacheUnknown: 0 }))).toBe(true);
		expect(hasKnownZeroCacheRead(usage({ input: 0, cacheReported: true }))).toBe(false);
		expect(hasKnownZeroCacheRead(usage({ input: 0, cacheWrite: 128, cacheReported: true, cacheUnknown: 0 }))).toBe(
			true,
		);
		expect(
			hasKnownZeroCacheRead(usage({ input: 128, cacheWrite: 128, cacheReported: true, cacheUnknown: 128 })),
		).toBe(false);
		expect(hasKnownZeroCacheRead(usage({ input: 0, cacheReported: false, cacheUnknown: 0 }))).toBe(false);
		expect(hasKnownZeroCacheRead(usage({ input: 0, cacheRead: 1, cacheReported: true, cacheUnknown: 0 }))).toBe(
			false,
		);
	});
});

const timestamp = "2026-11-01T00:00:00.000Z";

function assistant(id: string, usage: Usage, parentId: string | null = null): SessionMessageEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: {
			role: "assistant",
			api: "anthropic-messages",
			provider: "test",
			model: "model",
			content: [],
			stopReason: "stop",
			timestamp: Date.parse(timestamp),
			usage,
		},
	};
}

const previous = usage({ cacheWrite: 800, cache: telemetry("cold_start", { requestStartedAt: 1_000 }) });
const changed = usage({ input: 1_000, cache: telemetry("system_changed", { previousEntryId: "base" }) });

describe("estimateCacheMiss", () => {
	it("uses actual 1h write spend and the stored effective tier for a full miss", () => {
		const model: Model<"anthropic-messages"> = {
			id: "model",
			name: "Model",
			api: "anthropic-messages",
			provider: "test",
			baseUrl: "https://example.invalid",
			input: ["text"],
			contextWindow: 1_000_000,
			maxTokens: 1_000,
			reasoning: false,
			cost: {
				input: 3,
				output: 15,
				cacheRead: 0.3,
				cacheWrite: 3.75,
				tiers: [{ inputTokensAbove: 200_000, input: 6, output: 30, cacheRead: 0.6, cacheWrite: 7.5 }],
			},
		};
		const past = { ...previous, cacheWrite: 200_000 };
		const current = usage({
			input: 50_000,
			cacheWrite: 200_000,
			cacheWrite1h: 100_000,
			cache: telemetry("tools_changed", { previousEntryId: "base", requestStartedAt: 4_000 }),
		});
		calculateCost(model, current);

		const miss = estimateCacheMiss(current, past);
		expect(miss).toMatchObject({ reason: "tools_changed", missedTokens: 200_000, priced: true, idleMs: 3_000 });
		// 250k paid tokens cost $2.25, including 100k 1h writes at $12/M.
		expect(miss?.missedCost).toBeCloseTo((200_000 * (9 - 0.6)) / 1_000_000);
	});

	it("uses recorded read cost when available and otherwise leaves unpriced misses as tokens", () => {
		const current = usage({
			input: 500,
			cacheRead: 100,
			cost: { input: 0.005, output: 0, cacheRead: 0.0001, cacheWrite: 0, total: 0.0051 },
			cache: telemetry("body_rewrite", { previousEntryId: "base" }),
			pricing: {
				provider: "test",
				model: "model",
				revision: "stored",
				rates: { input: 10, output: 0, cacheRead: 5, cacheWrite: 0 },
			},
		});
		const miss = estimateCacheMiss(current, previous);
		expect(miss).toMatchObject({ missedTokens: 500, priced: true });
		expect(miss?.missedCost).toBeCloseTo(0.0045); // $10/M paid vs $1/M actually read
		expect(estimateCacheMiss({ ...current, cacheRead: 0, pricing: undefined }, previous)).toMatchObject({
			missedTokens: 500,
			missedCost: 0,
			priced: false,
		});
		expect(estimateCacheMiss({ ...current, cacheRead: 900 }, previous)).toBeUndefined();
	});

	it("does not count a previously uncached suffix as lost reuse", () => {
		const past = { ...previous, input: 9_000, cacheRead: 1_000, cacheWrite: 0 };
		const rewrite = usage({
			input: 9_000,
			cacheRead: 1_000,
			cache: telemetry("body_rewrite", { previousEntryId: "base" }),
		});
		expect(estimateCacheMiss(rewrite, past)).toBeUndefined();
		expect(estimateCacheMiss({ ...rewrite, input: 9_800, cacheRead: 200 }, past)?.missedTokens).toBe(800);
	});

	it.each([
		["expected rewrite", { expected: true }],
		["model switch", { modelKey: "test/other" }],
		["thinking switch", { thinkingLevel: "high" }],
		["retention switch", { cacheRetention: "long" }],
		["route switch", { scopeHash: "other-scope" }],
		["missing scope", { scopeHash: "" }],
		["no predecessor link", { previousEntryId: undefined }],
		["no carried body", { carriedMessages: 0 }],
	] satisfies [string, Partial<CacheTelemetry>][])("skips %s even with billed prompt tokens", (_name, overrides) => {
		const current = { ...changed, cache: telemetry("system_changed", { previousEntryId: "base", ...overrides }) };
		expect(estimateCacheMiss(current, previous)).toBeUndefined();
	});

	it.each([
		"unknown_split",
		"context_reset",
		"provider_unattributed",
		"legacy_unattributed",
		"cache_expired",
		"none",
	] as const)("does not charge %s even if a secondary reason is a client change", (primaryReason) => {
		const current = {
			...changed,
			cache: telemetry(primaryReason, {
				previousEntryId: "base",
				expected: false,
				reasons: [primaryReason, "tools_changed"],
			}),
		};
		expect(estimateCacheMiss(current, previous)).toBeUndefined();
	});

	it("requires both known splits and evidence the predecessor cached a nonempty body", () => {
		for (const override of [{ cacheReported: false, cacheUnknown: 0 }, { cacheUnknown: 1 }, { cache: undefined }]) {
			expect(estimateCacheMiss({ ...changed, ...override }, previous)).toBeUndefined();
			expect(estimateCacheMiss(changed, { ...previous, ...override })).toBeUndefined();
		}
		expect(estimateCacheMiss(changed, { ...previous, cacheWrite: 0, input: 800 })).toBeUndefined();
		expect(
			estimateCacheMiss(changed, { ...previous, cache: telemetry("cold_start", { bodyMessages: 0 }) }),
		).toBeUndefined();
		expect(
			estimateCacheMiss(
				{ ...changed, cache: telemetry("system_changed", { previousEntryId: "base", cacheRetention: "none" }) },
				{ ...previous, cache: telemetry("cold_start", { cacheRetention: "none" }) },
			),
		).toBeUndefined();
	});
});

describe("computeCacheStats", () => {
	it("keeps legacy usage and excludes unknown tokens and auxiliary requests from the warm rate", () => {
		const cold = assistant("cold", usage({ cacheRead: 20, cacheWrite: 80, cache: telemetry("cold_start") }));
		const entries: SessionEntry[] = [
			cold,
			assistant("legacy-unknown", usage({ input: 100, cacheReported: undefined })),
			assistant("legacy-known", usage({ input: 20, cacheRead: 180, cacheReported: undefined })),
			assistant(
				"partial",
				usage({
					input: 100,
					cacheUnknown: 60,
					cacheRead: 30,
					cacheReported: false,
					cache: telemetry("unknown_split"),
				}),
			),
			assistant("hit", usage({ input: 10, cacheRead: 90, cache: telemetry() })),
			assistant(
				"edit",
				usage({
					input: 30,
					cache: telemetry("body_rewrite", { previousEntryId: "hit", expected: true, bodyChange: "context_edit" }),
				}),
			),
			{
				type: "usage",
				id: "warm",
				parentId: "edit",
				timestamp,
				kind: "cache_warm",
				provider: "test",
				model: "model",
				usage: usage({ cacheRead: 200, cache: telemetry() }),
			},
		];
		const stats = computeCacheStats(entries);
		expect(stats).toMatchObject({
			observedRequests: 7,
			cacheUnknown: 160,
			coldStartKnownPrompt: 100,
			coldStartCacheRead: 20,
			warmKnownPrompt: 200,
			warmCacheRead: 120,
			missCount: 0,
		});
		expect(getKnownPromptTokens(stats)).toBe(700);
		expect(stats.reasonCounts).toEqual({ cold_start: 1, legacy_unattributed: 2, unknown_split: 1, body_rewrite: 1 });
		expect(stats.perReason.body_rewrite).toEqual({ turns: 1, expectedTurns: 1, missedTokens: 0, missedCost: 0 });
		expect(getWarmHitRate(stats)).toBe(0.6);
		expect(getWarmHitRate(computeCacheStats([cold]))).toBeUndefined();
		expect(getWarmHitRate(computeCacheStats([assistant("miss", changed)]))).toBe(0);
	});

	it("replays exact earlier assistant links, never the nearest request or another lane", () => {
		const base = assistant("base", previous);
		const interleaved: SessionEntry = {
			type: "usage",
			id: "summary-usage",
			parentId: "base",
			timestamp,
			kind: "compaction-attempt",
			provider: "test",
			model: "model",
			usage: { ...changed, cacheWrite: 10 },
		};
		const miss = assistant("miss", changed, interleaved.id);
		const entries = [
			base,
			interleaved,
			miss,
			assistant(
				"wrong-lane",
				{ ...changed, cache: telemetry("system_changed", { previousEntryId: interleaved.id }) },
				miss.id,
			),
			assistant("future-link", { ...changed, cache: telemetry("system_changed", { previousEntryId: "future" }) }),
			assistant("future", previous),
			assistant(
				"rewind",
				{ ...changed, cache: telemetry("body_rewrite", { bodyChange: "rewind", expected: true }) },
				base.id,
			),
		];
		const stats = computeCacheStats(entries);
		expect(stats).toMatchObject({
			observedRequests: 7,
			input: 5_000,
			cacheWrite: 1_610,
			missCount: 1,
			missedTokens: 800,
			missedCost: 0,
		});
		expect(stats.unpricedMissedTokens).toBe(800);
		expect(stats.perReason.system_changed).toEqual({
			turns: 4,
			expectedTurns: 0,
			missedTokens: 800,
			missedCost: 0,
			unpricedMissedTokens: 800,
		});
	});

	it("counts merged summary attempt reasons but bills the combined usage only once", () => {
		const first = usage({
			input: 40,
			cacheRead: 60,
			cache: telemetry("context_reset"),
			cost: { input: 0.02, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.02 },
		});
		const second = usage({
			input: 50,
			cacheReported: false,
			cache: telemetry("unknown_split"),
			cost: { input: 0.04, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.04 },
		});
		const entries: SessionEntry[] = [
			assistant("base", previous),
			{
				type: "compaction",
				id: "compact",
				parentId: "base",
				timestamp,
				summary: "summary",
				firstKeptEntryId: "compact",
				tokensBefore: 800,
				usage: combineUsage(first, second),
				details: { cacheAttempts: [first.cache, second.cache] },
			},
			{
				type: "branch_summary",
				id: "summary",
				parentId: "base",
				timestamp,
				fromId: "compact",
				summary: "branch summary",
				usage: { ...first, cache: changed.cache },
			},
			assistant("reset", usage({ input: 40, cache: telemetry("context_reset") }), "summary"),
		];
		const stats = computeCacheStats(entries);
		expect(stats).toMatchObject({
			observedRequests: 5,
			compactions: 1,
			input: 170,
			cacheRead: 120,
			cacheUnknown: 50,
			missCount: 0,
		});
		expect(stats.summaryCost).toBeCloseTo(0.08);
		expect(stats.cost).toBeCloseTo(0.08);
		expect(stats.reasonCounts).toEqual({ cold_start: 1, context_reset: 2, unknown_split: 1, system_changed: 1 });
		expect(stats.perReason.context_reset).toEqual({ turns: 2, expectedTurns: 2, missedTokens: 0, missedCost: 0 });
	});
});

describe("CacheStatsIndex", () => {
	it("folds only the suffix on append and rebuilds alternate, shortened and replaced paths", () => {
		const base = assistant("base", previous);
		const readUsage = vi.fn(() => previous);
		Object.defineProperty(base.message, "usage", { get: readUsage });
		const miss = assistant("miss", changed, "base");
		const fork = assistant("fork", usage({ cacheWrite: 300, cache: telemetry("context_reset") }), "base");
		const afterFork = assistant(
			"after-fork",
			{ ...changed, cache: telemetry("tools_changed", { previousEntryId: "fork" }) },
			"fork",
		);

		const index = new CacheStatsIndex();
		const entries = [base, miss];
		const start = index.refresh(entries);
		expect(start.missedTokens).toBe(800);
		entries.push(fork, afterFork);
		const appended = index.refresh(entries);
		expect(readUsage).toHaveBeenCalledTimes(1);
		expect(appended.missedTokens).toBe(1_100);
		expect(appended).toEqual(computeCacheStats(entries));
		expect(start.missedTokens).toBe(800);
		expect(index.refresh([...entries])).toEqual(appended);

		const branch = [base, fork, afterFork];
		expect(index.refresh(branch)).toEqual(computeCacheStats(branch));
		expect(index.refresh(branch.slice(0, 2)).missCount).toBe(0);
		index.refresh(branch);
		// Even keeping the same leaf object and ids, a replaced predecessor changes the estimate.
		const replaced = [
			base,
			assistant("fork", usage({ cacheWrite: 90, cache: telemetry("context_reset") }), "base"),
			afterFork,
		];
		const rebuilt = index.refresh(replaced);
		expect(rebuilt.missedTokens).toBe(90);
		expect(rebuilt).toEqual(computeCacheStats(replaced));
		expect(index.refresh([])).toEqual(computeCacheStats([]));
	});
});
