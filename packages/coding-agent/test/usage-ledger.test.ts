import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CacheTelemetry } from "@nanopi/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { UsageLedgerIndex } from "../src/core/usage-ledger.ts";
import { combineUsage } from "../src/core/usage-totals.ts";
import {
	formatUsageLedgerRow,
	getUsageLedger,
	startUsageLedger,
	startUsageLedgerRefresh,
} from "../src/modules/builtin-commands/status.ts";

const dirs: string[] = [];

function makeSessionsRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "nanopi-usage-ledger-"));
	dirs.push(root);
	return root;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type UsageLines = {
	input: number;
	output: number;
	cacheRead?: number;
	cacheWrite?: number;
	cacheReported?: boolean;
	cacheUnknown?: number;
	cache?: CacheTelemetry;
	total: number;
};

function assistantEntry(timestamp: number, usage: UsageLines, model = "claude-sonnet") {
	return {
		type: "message",
		id: `m-${timestamp}`,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message: {
			role: "assistant",
			provider: "anthropic",
			model,
			responseModel: model,
			usage: {
				input: usage.input,
				output: usage.output,
				cacheRead: usage.cacheRead ?? 0,
				cacheWrite: usage.cacheWrite ?? 0,
				cacheReported: usage.cacheReported,
				cacheUnknown: usage.cacheUnknown,
				cache: usage.cache,
				totalTokens: usage.input + usage.output,
				cost: { input: usage.total, output: 0, cacheRead: 0, cacheWrite: 0, total: usage.total },
			},
		},
	};
}

function writeSession(root: string, project: string, name: string, entries: unknown[]): string {
	const directory = join(root, project);
	mkdirSync(directory, { recursive: true });
	const file = join(directory, name);
	const header = {
		type: "session",
		version: 3,
		id: name.replace(".jsonl", "").split("_").pop(),
		timestamp: new Date().toISOString(),
		cwd: "/repo",
	};
	writeFileSync(file, `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	return file;
}

describe("UsageLedgerIndex", () => {
	it("sums usage across every project directory", async () => {
		const root = makeSessionsRoot();
		writeSession(root, "--repo--", "2026-11-01T00-00-00-000Z_a.jsonl", [
			assistantEntry(1, { input: 100, output: 20, cacheRead: 300, total: 0.5 }),
		]);
		writeSession(root, "--other--", "2026-11-02T00-00-00-000Z_b.jsonl", [
			assistantEntry(2, { input: 50, output: 10, total: 0.25 }),
		]);

		const index = new UsageLedgerIndex();
		await index.refresh(root);
		const ledger = index.totals();

		expect(ledger.files).toBe(2);
		expect(ledger.totals.input).toBe(150);
		expect(ledger.totals.output).toBe(30);
		expect(ledger.totals.cacheRead).toBe(300);
		expect(ledger.totals.cacheUnknown).toBe(50);
		expect(ledger.totals.cost).toBeCloseTo(0.75);
		expect(ledger.totals.responses).toBe(2);
		expect(ledger.totals.models).toBe(1);
		expect(ledger.totals.reportedCacheFiles).toBe(1);
		expect(formatUsageLedgerRow(ledger)).toContain("cache hit 75.0%");
	});

	it("keeps the known part of combined usage after reading it from JSONL", async () => {
		const root = makeSessionsRoot();
		const known = assistantEntry(1, {
			input: 30,
			output: 5,
			cacheRead: 90,
			cacheWrite: 30,
			cacheReported: true,
			cacheUnknown: 0,
			total: 0.25,
		});
		const unknown = assistantEntry(2, { input: 70, output: 10, cacheReported: false, cacheUnknown: 70, total: 0.5 });
		const usage = combineUsage(known.message.usage, unknown.message.usage);
		expect(usage).toMatchObject({ cacheReported: false, cacheUnknown: 70 });
		writeSession(root, "--repo--", "2026-11-01T00-00-00-000Z_a.jsonl", [
			{ ...known, message: { ...known.message, usage } },
		]);

		const index = new UsageLedgerIndex();
		await index.refresh(root);
		const ledger = index.totals();
		expect(ledger.totals).toMatchObject({ input: 100, output: 15, cacheRead: 90, cacheWrite: 30, cacheUnknown: 70 });
		expect(ledger.totals.cost).toBe(0.75);
		expect(formatUsageLedgerRow(ledger)).toContain("cache hit 60.0%");
	});

	it.each(["usage", "toolResult", "compaction", "branch_summary"] as const)(
		"accounts for the known tokens in %s usage without an assistant message",
		async (type) => {
			const root = makeSessionsRoot();
			const { id, parentId, timestamp, message } = assistantEntry(1, {
				input: 100,
				output: 10,
				cacheRead: 30,
				cacheReported: false,
				cacheUnknown: 60,
				total: 0.5,
			});
			const entry = { id, parentId, timestamp, usage: message.usage };
			writeSession(root, "--repo--", "2026-11-01T00-00-00-000Z_a.jsonl", [
				type === "toolResult"
					? { id, parentId, timestamp, type: "message", message: { role: "toolResult", usage: message.usage } }
					: { ...entry, type, kind: "cache_warm", provider: message.provider, model: message.model },
			]);
			const index = new UsageLedgerIndex();
			await index.refresh(root);
			const ledger = index.totals();
			expect(ledger.totals).toMatchObject({ input: 100, cacheUnknown: 60, cost: 0.5, responses: 0 });
			expect(formatUsageLedgerRow(ledger)).toContain("cache hit 42.9%");
		},
	);

	it("re-parses only the files whose size or mtime moved", async () => {
		const root = makeSessionsRoot();
		const first = writeSession(root, "--repo--", "2026-11-01T00-00-00-000Z_a.jsonl", [
			assistantEntry(1, { input: 100, output: 20, total: 0.5 }),
		]);
		writeSession(root, "--repo--", "2026-11-02T00-00-00-000Z_b.jsonl", [
			assistantEntry(2, { input: 10, output: 5, total: 0.1 }),
		]);

		const index = new UsageLedgerIndex();
		await index.refresh(root);
		expect(index.totals().totals.input).toBe(110);
		expect(formatUsageLedgerRow(index.totals())).toContain("cache not reported");

		// Appending grows mtime and size for exactly one file.
		const explicitMiss = assistantEntry(3, { input: 40, output: 4, cacheReported: true, total: 0.2 });
		writeFileSync(first, `${JSON.stringify(explicitMiss)}\n`, { flag: "a" });

		await index.refresh(root);
		const ledger = index.totals();
		expect(ledger.totals.input).toBe(150);
		expect(ledger.totals.cacheUnknown).toBe(110);
		expect(ledger.totals.cost).toBeCloseTo(0.8);
		expect(ledger.totals.reportedCacheFiles).toBe(1);
		expect(formatUsageLedgerRow(ledger)).toContain("cache hit 0.0%");
		const rebuilt = new UsageLedgerIndex();
		await rebuilt.refresh(root);
		expect(ledger).toEqual(rebuilt.totals());
	});

	it("buckets by entry's local month and resolves predecessor links across months, not files", async () => {
		const root = makeSessionsRoot();
		const december = new Date(2025, 11, 31, 23, 59, 59);
		const january = new Date(2026, 0, 1);
		const cold: CacheTelemetry = {
			version: 1,
			prefixHash: "prefix",
			systemHash: "system",
			toolsHash: "tools",
			toolSchemaTokens: 100,
			bodyHash: "body",
			bodyMessages: 2,
			carriedMessages: 0,
			bodyChanged: false,
			modelKey: "anthropic/claude-sonnet",
			cacheRetention: "short",
			scopeHash: "scope",
			primaryReason: "cold_start",
			reasons: ["cold_start"],
			expected: true,
			coldStart: true,
			modelChanged: false,
			cacheReported: true,
		};
		const prior = assistantEntry(december.getTime(), {
			input: 1_000,
			output: 20,
			cacheWrite: 9_000,
			cacheReported: true,
			cache: cold,
			total: 0.02,
		});
		const path = writeSession(root, "--repo--", "2025-12-01T00-00-00-000Z_a.jsonl", [prior]);
		const index = new UsageLedgerIndex();
		await index.refresh(root);
		expect(index.totals(january)).not.toHaveProperty("monthCache");

		const miss = {
			...assistantEntry(january.getTime(), {
				input: 9_000,
				output: 20,
				cacheRead: 1_000,
				cacheReported: true,
				cache: {
					...cold,
					toolsHash: "changed-tools",
					carriedMessages: 2,
					expected: false,
					coldStart: false,
					previousEntryId: prior.id,
					primaryReason: "tools_changed",
					reasons: ["tools_changed"],
					requestStartedAt: december.getTime(),
				},
				total: 0.082,
			}),
			parentId: prior.id,
		};
		miss.message.usage.cost.input = 0.081;
		miss.message.usage.cost.cacheRead = 0.001;
		writeFileSync(path, `${JSON.stringify(miss)}\n`, { flag: "a" });
		writeSession(root, "--other--", "2026-01-01T00-00-00-000Z_b.jsonl", [miss]);
		await index.refresh(root);

		const ledger = index.totals(january);
		expect(ledger.totals).toMatchObject({
			input: 19_000,
			output: 60,
			responses: 3,
			models: 1,
			reportedCacheFiles: 2,
		});
		// 9k tokens were cached in December and 1k were read back in January. The previously uncached 1k is not lost reuse.
		expect(ledger.cache).toMatchObject({ observedRequests: 3, missCount: 1, missedTokens: 8_000 });
		expect(ledger.monthCache).toMatchObject({
			input: 18_000,
			observedRequests: 2,
			missCount: 1,
			missedTokens: 8_000,
			reasonCounts: { tools_changed: 2 },
		});
		expect(ledger.monthCache?.missedCost).toBeCloseTo(0.064);
		expect(ledger.monthCache?.perReason.tools_changed?.missedCost).toBeCloseTo(0.064);
		expect(index.totals(december.getTime()).monthCache).toMatchObject({
			input: 1_000,
			observedRequests: 1,
			missCount: 0,
			reasonCounts: { cold_start: 1 },
		});
		expect(index.totals(new Date(2025, 0, 1))).not.toHaveProperty("monthCache");

		const rebuilt = new UsageLedgerIndex();
		await rebuilt.refresh(root);
		expect(ledger).toEqual(rebuilt.totals(january));
	});

	it("drops files that disappeared", async () => {
		const root = makeSessionsRoot();
		const file = writeSession(root, "--repo--", "2026-11-01T00-00-00-000Z_a.jsonl", [
			assistantEntry(1, { input: 100, output: 20, total: 0.5 }),
		]);

		const index = new UsageLedgerIndex();
		await index.refresh(root);
		expect(index.totals().files).toBe(1);

		rmSync(file);
		await index.refresh(root);
		expect(index.totals().files).toBe(0);
		expect(index.totals().totals.input).toBe(0);
		const rebuilt = new UsageLedgerIndex();
		await rebuilt.refresh(root);
		expect(index.totals()).toEqual(rebuilt.totals());
	});

	it("reports an empty ledger for a missing sessions directory", async () => {
		const index = new UsageLedgerIndex();
		await index.refresh(join(tmpdir(), "nanopi-usage-ledger-does-not-exist"));
		expect(index.totals()).toEqual({
			updatedAt: null,
			files: 0,
			totals: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cacheUnknown: 0,
				cost: 0,
				reportedCacheFiles: 0,
				models: 0,
				responses: 0,
			},
		});
	});
});

describe("/status ledger refresh", () => {
	it("refreshes an already-opened directory and notifies subscribers after an append", async () => {
		const root = makeSessionsRoot();
		const file = writeSession(root, "--repo--", "2026-11-01T00-00-00-000Z_a.jsonl", [
			assistantEntry(1, { input: 100, output: 20, total: 0.5 }),
		]);
		expect((await getUsageLedger(root))?.totals.input).toBe(100);
		writeFileSync(file, `${JSON.stringify(assistantEntry(2, { input: 60, output: 10, total: 0.2 }))}\n`, {
			flag: "a",
		});
		startUsageLedger(root);
		let updates = 0;
		const unsubscribe = startUsageLedgerRefresh(() => {
			updates++;
		});
		expect((await getUsageLedger(root))?.totals.input).toBe(160);
		expect(updates).toBe(1);
		unsubscribe();
	});
});

describe("formatUsageLedgerRow", () => {
	it("says indexing while the first pass is running", () => {
		expect(formatUsageLedgerRow(undefined)).toBe("indexing...");
	});

	it("renders tokens, cost, and the cache hit rate", () => {
		const row = formatUsageLedgerRow({
			updatedAt: null,
			files: 2,
			totals: {
				input: 900,
				output: 100,
				cacheRead: 1_000,
				cacheWrite: 0,
				cacheUnknown: 400,
				cost: 1.5,
				reportedCacheFiles: 1,
				models: 2,
				responses: 4,
			},
		});
		expect(row).toBe("1.0k tokens, $1.50 over 2 sessions (4 responses), cache hit 66.7%");
	});

	it.each([0, 1])("says cache not reported for all-unknown usage with %i assistant responses", (responses) => {
		const row = formatUsageLedgerRow({
			updatedAt: null,
			files: 1,
			totals: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				cacheUnknown: 100,
				cost: 0.1,
				reportedCacheFiles: 0,
				models: 1,
				responses,
			},
		});
		expect(row).toContain("cache not reported");
		expect(row).not.toContain("0.0%");
	});

	it("says so when there are no sessions", () => {
		expect(
			formatUsageLedgerRow({
				updatedAt: null,
				files: 0,
				totals: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cacheUnknown: 0,
					cost: 0,
					reportedCacheFiles: 0,
					models: 0,
					responses: 0,
				},
			}),
		).toBe("no sessions yet");
	});
});
