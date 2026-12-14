import { afterEach, describe, expect, it, vi } from "vitest";
import { stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import { getModel, normalizeContext } from "../src/compat.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { AssistantMessage } from "../src/types.ts";

const model = getModel("openai", "gpt-5.4");
const systemPrompt = "You are helpful.";
const sessionId = "continuation-session";
const windowMetadata = {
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
	[
		`data: ${JSON.stringify({ type: "response.created", response: { id } })}\n\n`,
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
		})}\n\n`,
		`data: ${JSON.stringify({
			type: "response.completed",
			response: { id, status: "completed", usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } },
		})}\n\n`,
		"data: [DONE]\n\n",
	].join("");

/** Capture the actual request body from fetch, not the onPayload hook (which runs before the delta). */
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

async function request(messages: Parameters<typeof normalizeContext>[0]["messages"]) {
	return streamOpenAIResponses(model, normalizeContext({ systemPrompt, messages }), {
		apiKey: "sk-test-key",
		sessionId,
		cacheRetention: "short",
		metadata: windowMetadata,
	}).result();
}

afterEach(() => {
	cleanupSessionResources();
	vi.restoreAllMocks();
});

describe("OpenAI Responses HTTP continuation", () => {
	it("sends only the new tail with previous_response_id on a continued conversation", async () => {
		const sent = mockFetch([completedEvent("resp_1", "hello"), completedEvent("resp_2", "world")]);
		const first = await request([{ role: "user", content: "hi", timestamp: 1 }]);
		expect(first.stopReason).toBe("stop");

		const user1 = { role: "user" as const, content: "hi", timestamp: 1 };
		const second = await request([user1, first as AssistantMessage, { role: "user", content: "next", timestamp: 2 }]);
		expect(second.stopReason).toBe("stop");
		expect(sent).toHaveLength(2);
		expect(sent[0].previous_response_id).toBeUndefined();
		expect(sent[1].previous_response_id).toBe("resp_1");
		const input = sent[1].input as unknown[];
		expect(input).toHaveLength(1);
		expect(input[0]).toMatchObject({ role: "user", content: [{ type: "input_text", text: "next" }] });
	});

	it("does not reuse a continuation across a window change", async () => {
		const sent = mockFetch([completedEvent("resp_1", "hello"), completedEvent("resp_2", "world")]);
		const first = await request([{ role: "user", content: "hi", timestamp: 1 }]);
		const user1 = { role: "user" as const, content: "hi", timestamp: 1 };
		const messages = [user1, first as AssistantMessage, { role: "user" as const, content: "next", timestamp: 2 }];
		// Same session, but the window id changed (as after a compaction).
		const result = await streamOpenAIResponses(model, normalizeContext({ systemPrompt, messages }), {
			apiKey: "sk-test-key",
			sessionId,
			metadata: {
				"nanopi.requestIdentity": {
					...windowMetadata["nanopi.requestIdentity"],
					windowId: `${sessionId}:1`,
				},
			},
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(sent).toHaveLength(2);
		expect(sent[1].previous_response_id).toBeUndefined();
	});

	it("replays the full input when the gateway credential changes", async () => {
		const gateway = {
			...model,
			provider: "cloudflare-ai-gateway",
			baseUrl: "https://gateway.ai.cloudflare.com/v1/account/gateway/openai",
		};
		const sent = mockFetch([completedEvent("resp_1", "hello"), completedEvent("resp_2", "world")]);
		const user = { role: "user" as const, content: "hi", timestamp: 1 };
		const first = await streamOpenAIResponses(gateway, normalizeContext({ messages: [user] }), {
			sessionId,
			headers: { "cf-aig-authorization": "Bearer gateway-1" },
		}).result();
		const second = await streamOpenAIResponses(
			gateway,
			normalizeContext({ messages: [user, first, { role: "user", content: "next", timestamp: 2 }] }),
			{ sessionId, headers: { "CF-AIG-Authorization": "Bearer gateway-2" } },
		).result();
		expect(second.stopReason).toBe("stop");
		expect(sent).toHaveLength(2);
		expect(sent[1].previous_response_id).toBeUndefined();
		expect(sent[1].input).toHaveLength(3);
		const headers = vi.mocked(globalThis.fetch).mock.calls.map(([, init]) => new Headers(init?.headers));
		expect(headers.map((requestHeaders) => requestHeaders.get("cf-aig-authorization"))).toEqual([
			"Bearer gateway-1",
			"Bearer gateway-2",
		]);
	});

	it.each(["short", "none"] as const)(
		"replays requests without a session ID at cache retention %s",
		async (cacheRetention) => {
			const sent = mockFetch([completedEvent("resp_1", "hello"), completedEvent("resp_2", "world")]);
			const user = { role: "user" as const, content: "hi", timestamp: 1 };
			const options = { apiKey: "sk-test-key" };
			const first = await streamOpenAIResponses(model, normalizeContext({ messages: [user] }), options).result();
			const second = await streamOpenAIResponses(
				model,
				normalizeContext({ messages: [user, first, { role: "user", content: "next", timestamp: 2 }] }),
				{ ...options, cacheRetention },
			).result();
			expect(second.stopReason).toBe("stop");
			expect(sent[1].previous_response_id).toBeUndefined();
			expect(sent[1].input).toHaveLength(3);
		},
	);

	it("continues correctly when configuration_update effort items are enabled", async () => {
		// github-copilot effort models carry `configuration_update` items and use
		// `previous_response_id`. A full replay ends with a fresh trailing marker,
		// so it must not shift the stored assistant items in the prefix.
		const copilot = {
			...getModel("openai", "gpt-6-sol"),
			provider: "github-copilot",
			baseUrl: "https://copilot.example",
			compat: { supportsMidConvoEffort: true },
		};
		const sent = mockFetch([completedEvent("resp_1", "hello"), completedEvent("resp_2", "world")]);
		const options = {
			apiKey: "sk-test-key",
			sessionId,
			cacheRetention: "short" as const,
			metadata: windowMetadata,
			reasoningEffort: "low" as const,
		};
		const first = await streamOpenAIResponses(
			copilot,
			normalizeContext({ systemPrompt, messages: [{ role: "user", content: "hi", timestamp: 1 }] }),
			options,
		).result();
		expect(first.stopReason).toBe("stop");
		expect(first.providerThinkingLevel).toBe("low");

		const user1 = { role: "user" as const, content: "hi", timestamp: 1 };
		const second = await streamOpenAIResponses(
			copilot,
			normalizeContext({
				systemPrompt,
				messages: [user1, first as AssistantMessage, { role: "user", content: "next", timestamp: 2 }],
			}),
			options,
		).result();
		expect(second.stopReason).toBe("stop");
		expect(sent).toHaveLength(2);
		expect(sent[0].previous_response_id).toBeUndefined();
		expect(sent[1].previous_response_id).toBe("resp_1");
		const input = sent[1].input as Array<{ type?: string; role?: string; reasoning?: { effort?: string } }>;
		// Only the new user turn and the fresh trailing effort marker go out; the
		// assistant's own message/configuration_update are covered by the stored id.
		expect(input.map((item) => item.type ?? item.role)).toEqual(["user", "configuration_update"]);
		expect(input.at(-1)).toMatchObject({ reasoning: { effort: "low" } });
	});

	it("falls back to full input and backs off after a missing response", async () => {
		const sent = mockFetch([
			completedEvent("resp_1", "hello"),
			{
				status: 404,
				body: JSON.stringify({
					error: { code: "previous_response_not_found", message: "Previous response not found" },
				}),
			},
			completedEvent("resp_2", "recovered"),
			completedEvent("resp_3", "done"),
		]);
		let injectStaleId = false;
		const requestWithStaleId = (messages: Parameters<typeof normalizeContext>[0]["messages"]) =>
			streamOpenAIResponses(model, normalizeContext({ systemPrompt, messages }), {
				apiKey: "sk-test-key",
				sessionId,
				cacheRetention: "short",
				metadata: windowMetadata,
				onPayload: (payload) =>
					injectStaleId ? { ...(payload as object), previous_response_id: "resp_stale" } : payload,
			}).result();
		const first = await requestWithStaleId([{ role: "user", content: "hi", timestamp: 1 }]);
		const user1 = { role: "user" as const, content: "hi", timestamp: 1 };
		const user2 = { role: "user" as const, content: "next", timestamp: 2 };
		injectStaleId = true;
		const second = await requestWithStaleId([user1, first, user2]);
		expect(second.stopReason).toBe("stop");
		injectStaleId = false;
		const third = await requestWithStaleId([
			user1,
			first,
			user2,
			second,
			{ role: "user", content: "last", timestamp: 3 },
		]);
		expect(third.stopReason).toBe("stop");
		expect(sent).toHaveLength(4);
		expect(sent[0].previous_response_id).toBeUndefined();
		expect(sent[1].previous_response_id).toBe("resp_1");
		expect(sent[2].previous_response_id).toBeUndefined();
		expect((sent[2].input as unknown[]).length).toBeGreaterThan(1);
		expect(sent[3].previous_response_id).toBeUndefined();
		expect(sent[3].input).toHaveLength(6);
	});
});
