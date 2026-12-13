import { afterEach, describe, expect, it, vi } from "vitest";
import { stream as streamAzureResponses } from "../src/api/azure-openai-responses.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { AssistantMessage, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"azure-openai-responses"> = {
	id: "gpt-5-mini",
	name: "GPT-5 Mini",
	api: "azure-openai-responses",
	provider: "azure",
	baseUrl: "https://example.openai.azure.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400000,
	maxTokens: 128000,
};

const sessionId = "azure-continuation-session";
const metadata = {
	"nanopi.requestIdentity": {
		sessionId,
		threadId: sessionId,
		turnId: "turn-1",
		requestKind: "turn",
		startedAt: 1,
		windowId: `${sessionId}:0`,
	},
};

const completedEvent = (id: string, text: string) =>
	`${[
		`data: ${JSON.stringify({ type: "response.created", response: { id } })}`,
		`data: ${JSON.stringify({
			type: "response.output_item.done",
			output_index: 0,
			item: {
				type: "message",
				id: `msg_${id}`,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text, annotations: [] }],
			},
		})}`,
		`data: ${JSON.stringify({
			type: "response.completed",
			response: { id, status: "completed", usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } },
		})}`,
		"data: [DONE]",
	].join("\n\n")}\n\n`;

function mockFetch(responses: Array<string | { status: number; body: string }>) {
	const sent: Array<Record<string, unknown>> = [];
	let index = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
		sent.push(JSON.parse((vi.mocked(globalThis.fetch).mock.calls.at(-1)?.[1] as RequestInit)?.body as string));
		const value = responses[Math.min(index, responses.length - 1)];
		index++;
		if (typeof value === "string") {
			return new Response(value, { status: 200, headers: { "content-type": "text/event-stream" } });
		}
		return new Response(value.body, { status: value.status, headers: { "content-type": "application/json" } });
	});
	return sent;
}

afterEach(() => {
	cleanupSessionResources();
	vi.restoreAllMocks();
});

describe("Azure OpenAI Responses HTTP continuation", () => {
	it("continues with previous_response_id and falls back without a stale id on not-found", async () => {
		const sent = mockFetch([
			completedEvent("resp_1", "hello"),
			{
				status: 404,
				body: JSON.stringify({ error: { code: "previous_response_not_found", message: "not found" } }),
			},
			completedEvent("resp_2", "recovered"),
		]);
		let injectStaleId = false;
		const requestWithStaleId = (messages: Parameters<typeof normalizeContext>[0]["messages"]) =>
			streamAzureResponses(model, normalizeContext({ messages }), {
				apiKey: "test-key",
				sessionId,
				cacheRetention: "short",
				azureApiVersion: "2025-04-01-preview",
				metadata,
				onPayload: (payload) =>
					injectStaleId ? { ...(payload as object), previous_response_id: "resp_stale" } : payload,
			}).result();
		const first = await requestWithStaleId([{ role: "user", content: "hi", timestamp: 1 }]);
		const user1 = { role: "user" as const, content: "hi", timestamp: 1 };
		injectStaleId = true;
		const second = await requestWithStaleId([
			user1,
			first as AssistantMessage,
			{ role: "user", content: "next", timestamp: 2 },
		]);
		expect(second.stopReason).toBe("stop");
		expect(sent).toHaveLength(3);
		expect(sent[0].previous_response_id).toBeUndefined();
		expect(sent[1].previous_response_id).toBe("resp_1");
		expect(sent[2].previous_response_id).toBeUndefined();
		expect((sent[2].input as unknown[]).length).toBeGreaterThan((sent[1].input as unknown[]).length);
	});

	it("sends the full input without a prompt cache key when a session opts out", async () => {
		const sent = mockFetch([completedEvent("resp_1", "hello"), completedEvent("resp_2", "world")]);
		const user = { role: "user" as const, content: "hi", timestamp: 1 };
		const options = { apiKey: "test-key", sessionId, metadata };
		const first = await streamAzureResponses(model, normalizeContext({ messages: [user] }), options).result();
		const second = await streamAzureResponses(
			model,
			normalizeContext({ messages: [user, first, { role: "user", content: "next", timestamp: 2 }] }),
			{ ...options, cacheRetention: "none" },
		).result();
		expect(second.stopReason).toBe("stop");
		expect(sent[0].prompt_cache_key).toBe(sessionId);
		expect(sent[1].prompt_cache_key).toBeUndefined();
		expect(sent[1].previous_response_id).toBeUndefined();
		expect(sent[1].input).toHaveLength(3);
	});
});
