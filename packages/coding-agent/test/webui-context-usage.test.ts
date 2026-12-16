import type { Model } from "@nanopi/pi-ai";
import { describe, expect, test } from "vitest";
import { buildSessionProjection, parseSessionEntries } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { contextUsageOf, readSessionMessages, sessionBranchEntries } from "../src/modes/webui/webui-server.ts";

function usage(input: number, cacheRead = 0) {
	return {
		input,
		output: 100,
		cacheRead,
		cacheWrite: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
	};
}

function sessionFixture() {
	const messages = [
		{
			role: "system",
			content: "system preamble",
			sections: {
				rules: "<rules>be brief</rules>",
				project_context: "<project_context>project rules</project_context>",
			},
			timestamp: 1,
		},
		{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 2 },
		{
			role: "assistant",
			content: [{ type: "text", text: "hi" }],
			usage: usage(2000, 500),
			stopReason: "stop",
			timestamp: 3,
		},
	];
	return {
		getContextUsage: () => ({ tokens: 3000, contextWindow: 10000, percent: 30 }),
		getActiveToolNames: () => [],
		settingsManager: {
			getCompactionSettings: () => ({
				enabled: true,
				reserveTokens: 2000,
				keepRecentTokens: 0,
				growthGateTokens: 0,
			}),
		},
		model: { contextWindow: 10000 },
		messageTypes: new Map(),
		sessionManager: { buildSessionProjection: () => ({ messages }) },
	};
}

// Issue #939: the webui context meter must print the rows the TUI /context dialog does.
describe("contextUsageOf", () => {
	test("emits TUI dialog rows and named prompt sections", () => {
		const result = contextUsageOf(sessionFixture() as never);
		expect(result?.tokens).toBe(3000);
		expect(result?.message_count).toBe(3);
		expect(result?.compact_threshold).toBe(8000);
		expect(result?.provider_input).toBe(2500);
		const labels = result?.breakdown?.map((segment) => segment.label);
		expect(labels).toContain("工作区规则");
		expect(labels).toContain("记忆");
		expect(labels).toContain("对话");
		expect(labels).toContain("输出预留");
		expect(labels).toContain("剩余空间");
	});
});

const model: Model<"openai-completions"> = {
	id: "alpha",
	name: "Alpha",
	api: "openai-completions",
	provider: "faux",
	baseUrl: "http://127.0.0.1:1/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 10000,
	maxTokens: 2000,
};

const contextSource = {
	getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
	settingsManager: SettingsManager.inMemory({ compaction: { reserveTokens: 2000 } }),
	messageTypes: new Map(),
};

function transcript(): string {
	return [
		{
			type: "message",
			id: "user",
			parentId: null,
			message: { role: "user", content: "hello", timestamp: 1 },
		},
		{
			type: "message",
			id: "reply",
			parentId: "user",
			message: {
				role: "assistant",
				provider: "faux",
				model: "alpha",
				content: [{ type: "text", text: "hi" }],
				usage: usage(2000, 500),
				stopReason: "stop",
				timestamp: 2,
			},
		},
	]
		.map((entry) => JSON.stringify(entry))
		.join("\n");
}

// Historical sessions must report projected context, not a cumulative usage sum.
describe("restored context usage", () => {
	test("estimates history without opening a runtime and shares the live breakdown", () => {
		const content = transcript();
		const detail = readSessionMessages(content, contextSource);
		expect(detail.stats?.context_usage).toMatchObject({
			tokens: 2600,
			context_window: 10000,
			percent: 26,
			message_count: 2,
			compact_threshold: 8000,
			provider_input: 2500,
		});

		const projection = buildSessionProjection(sessionBranchEntries(parseSessionEntries(content)));
		expect(detail.stats?.context_usage).toEqual(
			contextUsageOf({
				...sessionFixture(),
				getContextUsage: () => ({ tokens: 2600, contextWindow: 10000, percent: 26 }),
				sessionManager: { buildSessionProjection: () => projection },
			} as never),
		);
	});

	test("ignores abandoned replies and includes messages after the last usage", () => {
		const entries = transcript()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		entries.splice(1, 0, {
			type: "message",
			id: "abandoned",
			parentId: "user",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "abandoned reply" }],
				usage: usage(90000),
				stopReason: "stop",
			},
		});
		entries.push({
			type: "message",
			id: "follow-up",
			parentId: "reply",
			message: { role: "user", content: "keep going", timestamp: 3 },
		});
		const detail = readSessionMessages(entries.map((entry) => JSON.stringify(entry)).join("\n"), contextSource);
		expect(detail.stats?.input).toBe(2000);
		expect(detail.stats?.context_usage?.tokens).toBeGreaterThan(2600);
		expect(detail.stats?.context_usage?.tokens).toBeLessThan(2700);
	});

	test("does not trust provider usage recorded before a context edit", () => {
		const content = `${transcript()}\n${JSON.stringify({
			type: "context_edit",
			id: "edit",
			parentId: "reply",
			targetId: "user",
			replacement: { content: "shorter" },
		})}`;
		const detail = readSessionMessages(content, contextSource);
		expect(detail.stats?.context_usage?.tokens).toBeLessThan(100);
	});

	test("does not invent an estimate for an unknown model or compacted history", () => {
		expect(
			readSessionMessages(transcript(), { ...contextSource, getModel: () => undefined }).stats?.context_usage,
		).toBeUndefined();
		const content = `${transcript()}\n${JSON.stringify({
			type: "compaction",
			id: "compacted",
			parentId: "reply",
			summary: "earlier work",
			firstKeptEntryId: "compacted",
			tokensBefore: 2600,
		})}`;
		const detail = readSessionMessages(content, contextSource);
		expect(detail.stats).toBeUndefined();
		expect(detail.stats_unavailable).toBe("compacted");
	});
});
