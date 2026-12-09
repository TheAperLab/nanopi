import type { AgentMessage } from "@nanopi/pi-agent-core";
import { describe, expect, it } from "vitest";
import {
	type CompactionSettings,
	DEFAULT_COMPACTION_SETTINGS,
	prepareCompaction,
	shouldCompact,
} from "../src/core/compaction/index.ts";
import type { SessionEntry, SessionMessageEntry } from "../src/core/session-manager.ts";

/**
 * The compaction defaults are sized for a large window: 16384 reserved and 20000 recent. On an
 * 8192-token window they cannot both hold, so a session crosses the reserve, asks to compact, and
 * the cut point that keeps 20000 recent tokens walks back to the first message: nothing is left to
 * summarize, `prepareCompaction` returns undefined, and the next turn tries again forever.
 */
const SMALL_WINDOW = 8192;

let lastId: string | null = null;
let entryCounter = 0;

function messageEntry(message: AgentMessage): SessionMessageEntry {
	const id = `small-window-${entryCounter++}`;
	const entry: SessionMessageEntry = {
		type: "message",
		id,
		parentId: lastId,
		timestamp: new Date().toISOString(),
		message,
	};
	lastId = id;
	return entry;
}

/** A turn of roughly `tokens` tokens, at four characters per token. */
function turn(index: number, tokens: number): SessionEntry[] {
	const text = `turn ${index} `.repeat(Math.ceil((tokens * 4) / 8));
	return [
		messageEntry({ role: "user", content: `request ${index}: ${text}`, timestamp: Date.now() }),
		messageEntry({
			role: "assistant",
			content: [{ type: "text", text: `answer ${index}: ${text}` }],
			usage: {
				input: tokens,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: tokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
		}),
	];
}

function history(entries: number, tokensPerTurn: number): SessionEntry[] {
	const out: SessionEntry[] = [];
	for (let i = 0; i < entries; i++) out.push(...turn(i, tokensPerTurn));
	return out;
}

const settings: CompactionSettings = { ...DEFAULT_COMPACTION_SETTINGS, enabled: true };

describe("compaction budget on a small context window", () => {
	it("prepares a compaction the threshold just asked for", () => {
		const entries = history(10, 1200);
		// The threshold fires well inside the window (the unbounded reserve would be larger).
		expect(entries.length).toBeGreaterThan(0);
		expect(shouldCompact(7000, SMALL_WINDOW, settings)).toBe(true);

		const preparation = prepareCompaction(entries, settings, undefined, SMALL_WINDOW);
		expect(preparation).toBeDefined();
		expect(preparation!.messagesToSummarize.length).toBeGreaterThan(0);
		// The kept tail fits the window it has to fit: half of it, at most.
		expect(preparation!.settings.keepRecentTokens).toBeLessThanOrEqual(SMALL_WINDOW / 2);
	});

	it("keeps the configured budget when it already fits the window", () => {
		const big = 200_000;
		expect(shouldCompact(190_000, big, settings)).toBe(true);
		const preparation = prepareCompaction(history(30, 1000), settings, undefined, big);
		expect(preparation!.settings.reserveTokens).toBe(settings.reserveTokens);
		expect(preparation!.settings.keepRecentTokens).toBe(settings.keepRecentTokens);
	});

	it("leaves an unknown window alone", () => {
		const preparation = prepareCompaction(history(10, 1200), settings, undefined, 0);
		expect(preparation!.settings.keepRecentTokens).toBe(settings.keepRecentTokens);
	});
});
