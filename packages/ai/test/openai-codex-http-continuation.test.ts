import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stream as streamOpenAICodexResponses } from "../src/api/openai-codex-responses.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { AssistantMessage, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-codex-responses"> = {
	id: "gpt-5.1-codex",
	name: "Codex",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400000,
	maxTokens: 128000,
};

const token = (() => {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
	).toString("base64");
	return `aaa.${payload}.bbb`;
})();

const sseEvent = (id: string, text: string) =>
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
			response: { id, status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } },
		})}`,
		"data: [DONE]",
	].join("\n\n")}\n\n`;

function decodeBody(body: RequestInit["body"] | undefined): Record<string, unknown> {
	if (typeof body === "string") return JSON.parse(body);
	if (body instanceof Uint8Array) {
		return JSON.parse(Buffer.from(zstdDecompressSync(body)).toString("utf8"));
	}
	throw new Error("unexpected body type");
}

function mockFetch(responses: Array<{ status: number; body: string; headers?: Record<string, string> }>) {
	const sent: Array<Record<string, unknown>> = [];
	let index = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
		sent.push(decodeBody(init?.body));
		const value = responses[Math.min(index, responses.length - 1)];
		index++;
		return new Response(value.body, {
			status: value.status,
			headers: { "content-type": "text/event-stream", ...value.headers },
		});
	});
	return sent;
}

const request = (
	messages: Parameters<typeof normalizeContext>[0]["messages"],
	identity: { turnId: string; startedAt: number },
	onPayload?: (payload: unknown) => unknown,
	options?: { maxRetries?: number; windowId?: string },
) =>
	streamOpenAICodexResponses(model, normalizeContext({ messages }), {
		apiKey: token,
		sessionId: "codex-continuation-session",
		cacheRetention: "short",
		transport: "sse",
		onPayload,
		maxRetries: options?.maxRetries,
		metadata: {
			"nanopi.requestIdentity": {
				sessionId: "codex-continuation-session",
				threadId: "codex-continuation-thread",
				windowId: options?.windowId ?? "codex-continuation-session:0",
				requestKind: "turn",
				...identity,
			},
		},
	}).result();

afterEach(() => {
	cleanupSessionResources();
	vi.restoreAllMocks();
});

describe("Codex SSE HTTP continuation", () => {
	it("sends only new input with previous_response_id and falls back on not-found", async () => {
		const sent = mockFetch([
			{ status: 200, body: sseEvent("resp_1", "Hello") },
			{
				status: 404,
				body: JSON.stringify({ error: { code: "previous_response_not_found", message: "not found" } }),
			},
			{ status: 200, body: sseEvent("resp_2", "Recovered") },
		]);
		const first = await request([{ role: "user", content: "hi", timestamp: 1 }], {
			turnId: "turn-1",
			startedAt: 1000,
		});
		expect(first.stopReason).toBe("stop");
		const user1 = { role: "user" as const, content: "hi", timestamp: 1 };
		const second = await request(
			[user1, first as AssistantMessage, { role: "user", content: "next", timestamp: 2 }],
			{ turnId: "turn-2", startedAt: 2000 },
			(payload) => ({ ...(payload as object), previous_response_id: "resp_stale" }),
		);
		expect(second.stopReason).toBe("stop");
		expect(sent).toHaveLength(3);
		expect(sent[0].previous_response_id).toBeUndefined();
		expect((sent[0].client_metadata as Record<string, string>).turn_id).toBe("turn-1");
		expect(sent[1].previous_response_id).toBe("resp_1");
		expect((sent[1].client_metadata as Record<string, string>).turn_id).toBe("turn-2");
		expect((sent[1].input as unknown[]).length).toBeLessThan((sent[2].input as unknown[]).length);
		expect(sent[2].previous_response_id).toBeUndefined();
	});

	it("does not restore the retry budget after the one full replay fallback", async () => {
		const notFound = JSON.stringify({
			error: { code: "previous_response_not_found", message: "service unavailable" },
		});
		const sent = mockFetch([
			{ status: 200, body: sseEvent("resp_1", "Hello") },
			{ status: 404, body: notFound },
			{ status: 404, body: notFound, headers: { "retry-after-ms": "0" } },
			{ status: 404, body: notFound, headers: { "retry-after-ms": "0" } },
			{ status: 404, body: notFound, headers: { "retry-after-ms": "0" } },
		]);
		const first = await request([{ role: "user", content: "hi", timestamp: 1 }], {
			turnId: "turn-1",
			startedAt: 1000,
		});
		const user1 = { role: "user" as const, content: "hi", timestamp: 1 };

		const second = await request(
			[user1, first as AssistantMessage, { role: "user", content: "next", timestamp: 2 }],
			{ turnId: "turn-2", startedAt: 2000 },
			undefined,
			{ maxRetries: 2 },
		);
		expect(second.stopReason).toBe("error");
		expect(second.errorMessage).toBe("service unavailable");

		// 1 initial + 1 delta + 1 full replay fallback + 1 retry for the persistent
		// error. The fallback does not restore the two-retry budget.
		expect(sent).toHaveLength(4);
		expect(sent[1].previous_response_id).toBe("resp_1");
		expect(sent[2].previous_response_id).toBeUndefined();
	});

	it.each([undefined, 2000])("forwards only the final unspent retry hint (%s)", async (finalHint) => {
		// Issue #1080: the agent should only wait on hints the adapter has yet to honor.
		vi.useFakeTimers();
		try {
			const sent = mockFetch([
				{ status: 429, body: "rate limited", headers: { "retry-after-ms": "1000" } },
				{
					status: 503,
					body: "service unavailable",
					headers: finalHint === undefined ? undefined : { "retry-after-ms": String(finalHint) },
				},
			]);
			const pending = request(
				[{ role: "user", content: "hi", timestamp: 1 }],
				{ turnId: "turn-1", startedAt: 1000 },
				undefined,
				{ maxRetries: 1 },
			);
			await vi.advanceTimersByTimeAsync(999);
			expect(sent).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(1);
			const result = await pending;
			expect(sent).toHaveLength(2);
			expect(result.stopReason).toBe("error");
			expect(result.retryAfterMs).toBe(finalHint);
		} finally {
			vi.useRealTimers();
		}
	});
});
