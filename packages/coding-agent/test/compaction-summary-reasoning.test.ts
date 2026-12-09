import type { StreamFn } from "@nanopi/pi-agent-core";
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Model,
	normalizeContext,
	type TranscriptContext,
	type UserMessage,
} from "@nanopi/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type CompactionPreparation,
	compact,
	completeSummarization,
	generateSummary,
	generateSummaryWithUsage,
	resolveRecalledEntries,
} from "../src/core/compaction/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";

// The summarizers take the request path from their caller instead of falling back to
// `completeSimple`. The session hands them its stream function; here the stand-in records the call
// and resolves it through `completeSimple`, so these tests keep asserting on request options.
const { completeSimpleMock } = vi.hoisted(() => ({
	completeSimpleMock: vi.fn(),
}));

const streamFn: StreamFn = async (model, context, options) => {
	const response = await completeSimpleMock(model, context, options);
	return { result: async () => response } as AssistantMessageEventStream;
};

function createModel(
	reasoning: boolean,
	maxTokens = 8192,
	compat?: Model<"anthropic-messages">["compat"],
): Model<"anthropic-messages"> {
	return {
		id: reasoning ? "reasoning-model" : "non-reasoning-model",
		name: reasoning ? "Reasoning Model" : "Non-reasoning Model",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens,
		...(compat ? { compat } : {}),
	};
}

const mockSummaryResponse: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "## Goal\nTest summary" }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	usage: {
		input: 10,
		output: 10,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 20,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: Date.now(),
};

const mockToolCallResponse: AssistantMessage = {
	...mockSummaryResponse,
	content: [{ type: "toolCall", id: "tool-call-1", name: "read", arguments: { path: "README.md" } }],
	stopReason: "toolUse",
};

const messages: UserMessage[] = [{ role: "user", content: "Summarize this.", timestamp: Date.now() }];

describe("generateSummary reasoning options", () => {
	beforeEach(() => {
		completeSimpleMock.mockReset();
		completeSimpleMock.mockResolvedValue(mockSummaryResponse);
	});

	it("uses the provided thinking level for reasoning-capable models", async () => {
		const result = await generateSummaryWithUsage(
			messages,
			createModel(true),
			undefined,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			"medium",
			streamFn,
		);

		expect(result.text).toBe("## Goal\nTest summary");
		expect(result.usage).toMatchObject({
			...mockSummaryResponse.usage,
			cache: { cacheRetention: "none", expected: true },
		});

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({
			reasoning: "medium",
			apiKey: "test-key",
		});
	});

	it("preserves the string result from generateSummary", async () => {
		await expect(
			generateSummary(
				messages,
				createModel(false),
				undefined,
				"test-key",
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				streamFn,
			),
		).resolves.toBe("## Goal\nTest summary");
	});

	it("uses fresh routing sessions without prompt caching", async () => {
		await generateSummary(
			messages,
			createModel(false),
			undefined,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			streamFn,
		);
		await generateSummary(
			messages,
			createModel(false),
			undefined,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			streamFn,
		);

		const requestOptions = completeSimpleMock.mock.calls.map((call) => call[2]);
		expect(requestOptions).toHaveLength(2);
		expect(requestOptions.every((options) => options?.cacheRetention === "none")).toBe(true);

		const sessionIds = requestOptions.map((options) => options?.sessionId);
		expect(sessionIds[0]).not.toBe(sessionIds[1]);
	});

	it("honors caller-supplied routing session and tool choice without prompt caching", async () => {
		await completeSummarization(
			createModel(false),
			normalizeContext({ systemPrompt: "Summarize", messages: [] }),
			{
				sessionId: "current-routing-session",
				cacheRetention: "long",
				toolChoice: "auto",
			},
			streamFn,
		);

		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({
			sessionId: "current-routing-session",
			cacheRetention: "none",
			toolChoice: "auto",
		});
	});

	it("preserves the previous summary without an empty history request for a split turn", async () => {
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: [],
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 100,
			previousSummary: "previous checkpoint",
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 2000, keepRecentTokens: 20 },
		};

		const result = await compact(
			preparation,
			createModel(false),
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			streamFn,
		);

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(result.summary).toContain("previous checkpoint");
		const requestContext = completeSimpleMock.mock.calls[0][1] as TranscriptContext;
		const prompt = JSON.stringify(requestContext.messages);
		// Regression test for #9652: clear boundaries and continuation wording avoid the reasoning-extraction false positive.
		expect(prompt).toContain("# Conversation\\n[User]: Summarize this.");
		expect(prompt).toContain("# Instructions\\nThe messages above are earlier context from an ongoing conversation.");
	});

	it("bounds tool arguments in both standalone requests and recalls the original from the transcript", async () => {
		const session = SessionManager.inMemory();
		const content = `${"one large fixture line \u{1F3AF}\n".repeat(500)}ORIGINAL-END`;
		const makeCall = (path: string): AssistantMessage => ({
			...mockSummaryResponse,
			content: [{ type: "toolCall", id: `write-${path}`, name: "write", arguments: { content, path } }],
			stopReason: "toolUse",
		});
		const history = makeCall("history.ts");
		const prefix = makeCall("prefix.ts");
		const historyId = session.appendMessage(history);
		const prefixId = session.appendMessage(prefix);
		const keptId = session.appendMessage(messages[0]);
		const historyInput = { ...history, entryId: historyId };
		const prefixInput = { ...prefix, entryId: prefixId };
		completeSimpleMock.mockResolvedValueOnce({
			...mockSummaryResponse,
			content: [
				{ type: "text", text: `## Progress\n- Wrote history.ts [r1]\n\n<refs>\n- [r1] ${historyId}\n</refs>` },
			],
		});
		const result = await compact(
			{
				firstKeptEntryId: keptId,
				messagesToSummarize: [historyInput],
				turnPrefixMessages: [prefixInput],
				isSplitTurn: true,
				tokensBefore: 30_000,
				fileOps: { read: new Set(), written: new Set(), edited: new Set() },
				settings: { enabled: true, reserveTokens: 2_000, keepRecentTokens: 20 },
			},
			createModel(false),
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			streamFn,
		);

		expect(completeSimpleMock).toHaveBeenCalledTimes(2);
		for (const [call, path, id] of [
			[0, "history.ts", historyId],
			[1, "prefix.ts", prefixId],
		] as const) {
			const prompt = (completeSimpleMock.mock.calls[call][1] as TranscriptContext).messages.find(
				(message) => message.role === "user",
			);
			const text = prompt?.content;
			expect(Array.isArray(text) && text[0]?.type === "text" && text[0].text).toEqual(
				expect.stringContaining(`path="${path}", content="one large fixture line`),
			);
			const serialized = JSON.stringify(prompt);
			expect(serialized).toContain(`transcript, entry ${id}`);
			expect(serialized).not.toContain("ORIGINAL-END");
			expect(serialized.length).toBeLessThan(content.length / 2);
		}

		session.appendCompaction(result.summary, keptId, result.tokensBefore);
		const recalled = resolveRecalledEntries(session, [1]);
		expect(recalled).toMatchObject({
			ok: true,
			entries: [{ entryId: historyId, text: expect.stringContaining(JSON.stringify(content)) }],
		});
	});

	it("rejects tool calls from conversation summaries", async () => {
		completeSimpleMock.mockResolvedValueOnce(mockToolCallResponse);

		await expect(
			generateSummaryWithUsage(
				messages,
				createModel(false),
				undefined,
				"test-key",
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				streamFn,
			),
		).rejects.toThrow("Summarization attempted to call a tool");
	});

	it("rejects tool calls from split-turn summaries", async () => {
		completeSimpleMock.mockResolvedValueOnce(mockToolCallResponse);
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: [],
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 100,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 2000, keepRecentTokens: 20 },
		};

		await expect(
			compact(preparation, createModel(false), "test-key", undefined, undefined, undefined, undefined, streamFn),
		).rejects.toThrow("Turn prefix summarization attempted to call a tool");
	});

	it("rejects a length-limited history summary", async () => {
		completeSimpleMock.mockResolvedValueOnce({
			...mockSummaryResponse,
			stopReason: "length",
			content: [{ type: "text", text: "partial" }],
		});

		await expect(
			generateSummaryWithUsage(
				messages,
				createModel(false),
				undefined,
				"test-key",
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				streamFn,
			),
		).rejects.toThrow("generation hit the token cap");
	});

	it("rejects a length-limited split-turn summary", async () => {
		completeSimpleMock.mockResolvedValueOnce({
			...mockSummaryResponse,
			stopReason: "length",
			content: [{ type: "text", text: "partial" }],
		});
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: [],
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 100,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 2000, keepRecentTokens: 20 },
		};

		await expect(
			compact(preparation, createModel(false), "test-key", undefined, undefined, undefined, undefined, streamFn),
		).rejects.toThrow("generation hit the token cap");
	});

	it("does not set reasoning when thinking is off", async () => {
		await generateSummary(
			messages,
			createModel(true),
			undefined,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			"off",
			streamFn,
		);

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({
			apiKey: "test-key",
		});
		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("reasoning");
	});

	it("does not set reasoning for non-reasoning models", async () => {
		await generateSummary(
			messages,
			createModel(false),
			undefined,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			"medium",
			streamFn,
		);

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({
			apiKey: "test-key",
		});
		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("reasoning");
	});

	it("leaves Anthropic refusal fallback handling to pi-ai model metadata", async () => {
		await generateSummary(
			messages,
			createModel(true, 8192, {
				allowedFallbackModels: [
					{
						provider: "anthropic",
						model: "claude-opus-4-8",
						cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
					},
				],
			}),
			undefined,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			streamFn,
		);

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("refusalFallbacks");
	});

	it("does not set Anthropic refusal fallback for models without allowed fallback targets", async () => {
		await generateSummary(
			messages,
			createModel(true),
			undefined,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			streamFn,
		);

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("refusalFallbacks");
	});

	it("leaves summary output sizing to the provider layer", async () => {
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: messages,
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 600000,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
		};

		const result = await compact(
			preparation,
			createModel(false, 128000),
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			streamFn,
		);

		expect(result.usage).toEqual({
			...mockSummaryResponse.usage,
			input: 20,
			output: 20,
			cacheReported: false,
			cacheUnknown: 20,
			totalTokens: 40,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});
		expect(result.details).toMatchObject({
			cacheAttempts: [
				expect.objectContaining({ bodyHash: expect.any(String) }),
				expect.objectContaining({ bodyHash: expect.any(String) }),
			],
		});
		// A fixed cap tied to reserveTokens made summaries hit the output limit once reasoning
		// used most of it (#9512, #9075). The provider layer sizes output from the request.
		expect(completeSimpleMock.mock.calls.map((call) => call[2])).not.toContainEqual(
			expect.objectContaining({ maxTokens: expect.any(Number) }),
		);
	});
});
