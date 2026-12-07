import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { type NanoPiMessagesOptions, stream, streamSimple } from "../src/api/nanopi-messages.ts";
import type { Api, AssistantMessageEvent, CacheTelemetry, Context, Model, StopReason } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

type RecordedRequest = {
	url: string;
	headers: IncomingMessage["headers"];
	body: unknown;
};

type ResponderOptions = {
	status?: number;
	headers?: Record<string, string>;
	events?: unknown[];
	rawBody?: string;
};

let server: Server | undefined;

afterEach(() => {
	server?.close();
	server = undefined;
});

async function startServer(options: ResponderOptions): Promise<{ baseUrl: string; requests: RecordedRequest[] }> {
	const requests: RecordedRequest[] = [];

	server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf-8");
			requests.push({
				url: request.url ?? "",
				headers: request.headers,
				body: raw ? JSON.parse(raw) : undefined,
			});

			if (options.status && options.status !== 200) {
				response.statusCode = options.status;
				response.setHeader("content-type", "application/json");
				response.end(options.rawBody ?? "{}");
				return;
			}

			response.statusCode = 200;
			response.setHeader("content-type", "text/event-stream");
			for (const [name, value] of Object.entries(options.headers ?? {})) {
				response.setHeader(name, value);
			}
			for (const event of options.events ?? []) {
				response.write(`data: ${JSON.stringify(event)}\n\n`);
			}
			response.end();
		});
	});

	await new Promise<void>((resolve) => {
		server!.listen(0, "127.0.0.1", () => resolve());
	});

	const address = server!.address() as AddressInfo;
	return { baseUrl: `http://127.0.0.1:${address.port}/v1`, requests };
}

function createModel(baseUrl: string): Model<"nanopi-messages"> {
	return {
		id: "auto",
		name: "Gateway Auto",
		api: "nanopi-messages",
		provider: "custom-gateway",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
		contextWindow: 128000,
		maxTokens: 16384,
	};
}

const context: Context = {
	messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
};

const usage = {
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 15,
	cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
};

describe("nanopi-messages", () => {
	it("streams text and tool calls and resolves the terminal message", async () => {
		const reportedUsage = { ...usage, cacheReported: true, cacheUnknown: 0 };
		const { baseUrl, requests } = await startServer({
			events: [
				{ type: "start" },
				{ type: "text_start", contentIndex: 0 },
				{ type: "text_delta", contentIndex: 0, delta: "Hel" },
				{ type: "text_delta", contentIndex: 0, delta: "lo" },
				{ type: "text_end", contentIndex: 0, content: "Hello" },
				{ type: "toolcall_start", contentIndex: 1, id: "call_1", toolName: "read" },
				{ type: "toolcall_delta", contentIndex: 1, delta: '{"path":' },
				{ type: "toolcall_delta", contentIndex: 1, delta: '"a.txt"}' },
				{
					type: "toolcall_end",
					contentIndex: 1,
					toolCall: { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.txt" } },
				},
				{
					type: "done",
					reason: "toolUse",
					usage: reportedUsage,
					responseId: "resp_1",
					providerThinkingLevel: "high",
				},
			],
		});
		const model = createModel(baseUrl);

		const events: AssistantMessageEvent[] = [];
		const partialStopReasons: StopReason[] = [];
		const eventStream = stream(model, normalizeContext(context), {
			apiKey: "test-key",
			sessionId: "session-1",
			toolChoice: "auto",
			maxTokens: 100,
			headers: { "x-custom": "1" },
		});
		for await (const event of eventStream) {
			if ("partial" in event) {
				partialStopReasons.push(event.partial.stopReason);
			}
			events.push(event);
		}
		const message = await eventStream.result();

		expect(partialStopReasons[0]).toBe("pending");
		expect(message.stopReason).toBe("toolUse");
		expect(message.usage).toStrictEqual(reportedUsage);
		expect(message.responseId).toBe("resp_1");
		expect(message.providerThinkingLevel).toBe("high");
		expect(message.model).toBe("auto");
		expect(message.provider).toBe("custom-gateway");
		expect(message.content).toEqual([
			{ type: "text", text: "Hello", textSignature: undefined },
			{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.txt" } },
		]);
		expect(events.some((event) => event.type === "text_delta")).toBe(true);
		expect(events.filter((event) => event.type === "toolcall_end")).toHaveLength(1);

		expect(requests).toHaveLength(1);
		const request = requests[0];
		expect(request.url).toBe("/v1/messages");
		expect(request.headers.authorization).toBe("Bearer test-key");
		expect(request.headers["x-custom"]).toBe("1");
		expect(request.body).toEqual({
			model: "auto",
			context,
			options: { maxTokens: 100, sessionId: "session-1", toolChoice: "auto" },
		});
	});

	it("does not forward host cache diagnostics in transcript usage", async () => {
		const { baseUrl, requests } = await startServer({ events: [{ type: "done", reason: "stop", usage }] });
		const cache: CacheTelemetry = {
			version: 1,
			prefixHash: "diagnostic-only",
			systemHash: "system",
			toolsHash: "tools",
			toolSchemaTokens: 0,
			bodyHash: "body",
			carriedMessages: 0,
			bodyChanged: false,
			modelKey: "gateway/auto",
			reasons: ["cold_start"],
			primaryReason: "cold_start",
			expected: true,
			coldStart: true,
			modelChanged: false,
			cacheReported: true,
		};
		const historicUsage = { ...usage, cache, cacheReported: true, cacheUnknown: 0 };
		await stream(
			createModel(baseUrl),
			normalizeContext({
				messages: [
					{
						role: "assistant",
						api: "nanopi-messages",
						provider: "custom-gateway",
						model: "auto",
						stopReason: "stop",
						content: [],
						timestamp: 1,
						usage: historicUsage,
					},
					{
						role: "toolResult",
						toolName: "read",
						toolCallId: "call",
						content: [],
						isError: false,
						timestamp: 2,
						usage: historicUsage,
					},
					...context.messages,
				],
			}),
			{ apiKey: "test-key" },
		).result();
		expect(JSON.stringify(requests[0].body)).not.toContain("diagnostic-only");
		expect(requests[0].body).toMatchObject({
			context: {
				messages: [
					{ usage: { ...usage, cacheReported: true, cacheUnknown: 0 } },
					{ usage: { ...usage, cacheReported: true, cacheUnknown: 0 } },
					context.messages[0],
				],
			},
		});
		expect(historicUsage.cache).toBe(cache);
	});

	it("marks truncated tool-call arguments at toolcall_end instead of keeping the parsed prefix", async () => {
		const truncated = '{"command": "rm -rf /tmp/build", "timeout": 30000, "confir';
		const { baseUrl } = await startServer({
			events: [
				{ type: "start" },
				{ type: "toolcall_start", contentIndex: 0, id: "call_1", toolName: "bash" },
				{ type: "toolcall_delta", contentIndex: 0, delta: truncated.slice(0, 20) },
				{ type: "toolcall_delta", contentIndex: 0, delta: truncated.slice(20) },
				{
					type: "toolcall_end",
					contentIndex: 0,
					// The backend hands back its own partial parse of the truncated text.
					toolCall: {
						type: "toolCall",
						id: "call_1",
						name: "bash",
						arguments: { command: "rm -rf /tmp/build" },
					},
				},
				{ type: "done", reason: "length", usage },
			],
		});
		const model = createModel(baseUrl);

		const events: AssistantMessageEvent[] = [];
		const eventStream = stream(model, normalizeContext(context), { apiKey: "test-key" });
		for await (const event of eventStream) {
			events.push(event);
		}
		const message = await eventStream.result();

		const toolCall = message.content[0];
		if (toolCall?.type !== "toolCall") throw new Error("Expected toolCall block");
		expect(toolCall.name).toBe("bash");
		expect(toolCall.id).toBe("call_1");
		expect(toolCall.arguments).toEqual({});
		expect(toolCall.argumentsError?.endsWith(`Received arguments:\n${truncated}`)).toBe(true);

		const toolcallEnd = events.find((event) => event.type === "toolcall_end");
		if (toolcallEnd?.type !== "toolcall_end") throw new Error("Expected toolcall_end event");
		expect(toolcallEnd.toolCall).toBe(toolCall);
	});

	it("keeps tool-call arguments that parse cleanly", async () => {
		const { baseUrl } = await startServer({
			events: [
				{ type: "start" },
				{ type: "toolcall_start", contentIndex: 0, id: "call_1", toolName: "bash" },
				{ type: "toolcall_delta", contentIndex: 0, delta: '{"command": "ls -la"}' },
				{
					type: "toolcall_end",
					contentIndex: 0,
					toolCall: { type: "toolCall", id: "call_1", name: "bash", arguments: {} },
				},
				{ type: "done", reason: "toolUse", usage },
			],
		});
		const model = createModel(baseUrl);

		const message = await stream(model, normalizeContext(context), { apiKey: "test-key" }).result();

		const toolCall = message.content[0];
		if (toolCall?.type !== "toolCall") throw new Error("Expected toolCall block");
		expect(toolCall.arguments).toEqual({ command: "ls -la" });
		expect(toolCall.argumentsError).toBeUndefined();
	});

	it("forwards parsed wire events in order before converting them", async () => {
		const wireEvents = [
			{ type: "start" },
			{ type: "text_start", contentIndex: 0 },
			{ type: "text_delta", contentIndex: 0, delta: "Hello", gatewayField: "upstream-value" },
			{ type: "text_end", contentIndex: 0, content: "Hello" },
			{ type: "done", reason: "stop", usage, responseId: "resp_1" },
		];
		const { baseUrl } = await startServer({ events: wireEvents });
		const model = createModel(baseUrl);
		const received: unknown[] = [];
		const eventModels: Model<Api>[] = [];
		const message = await streamSimple(model, normalizeContext(context), {
			apiKey: "test-key",
			onProviderStreamEvent: async (event, eventModel) => {
				await Promise.resolve();
				received.push(event);
				eventModels.push(eventModel);
			},
		}).result();

		expect(received).toEqual(wireEvents);
		expect(eventModels).toEqual(wireEvents.map(() => model));
		expect(message.usage).toStrictEqual(usage);
		expect(message.stopReason).toBe("stop");
		expect(message.responseId).toBe("resp_1");
		expect(message.content).toEqual([{ type: "text", text: "Hello", textSignature: undefined }]);
	});

	it("appends debug=1 and reports response headers via onResponse", async () => {
		const { baseUrl, requests } = await startServer({
			headers: { "x-pi-gateway-upstream-provider": "anthropic" },
			events: [{ type: "done", reason: "stop", usage }],
		});
		const model = createModel(baseUrl);

		let observedHeaders: Record<string, string> | undefined;
		const options = {
			apiKey: "test-key",
			debug: true,
			onResponse: (response) => {
				observedHeaders = response.headers;
			},
		} satisfies NanoPiMessagesOptions;
		const message = await streamSimple(model, normalizeContext(context), options).result();

		expect(message.stopReason).toBe("stop");
		expect(requests[0].url).toBe("/v1/messages?debug=1");
		expect(observedHeaders?.["x-pi-gateway-upstream-provider"]).toBe("anthropic");
	});

	it("surfaces backend error responses with diagnostics", async () => {
		const { baseUrl } = await startServer({
			status: 401,
			rawBody: JSON.stringify({ error: { message: "Token expired", code: "unauthorized" } }),
		});
		const model = createModel(baseUrl);

		const message = await stream(model, normalizeContext(context), { apiKey: "stale" }).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("401");
		expect(message.errorMessage).toContain("Token expired");
		expect(message.errorMessage).toContain("unauthorized");
		expect(message.diagnostics?.[0]?.type).toBe("pi_messages_response_failure");
		expect(message.diagnostics?.[0]?.details?.status).toBe(401);
	});

	it("propagates server-sent error events", async () => {
		const unreportedUsage = { ...usage, cacheReported: false, cacheUnknown: usage.input };
		const { baseUrl } = await startServer({
			events: [
				{ type: "start" },
				{ type: "error", reason: "error", usage: unreportedUsage, errorMessage: "Upstream failed" },
			],
		});
		const model = createModel(baseUrl);

		const message = await stream(model, normalizeContext(context), { apiKey: "test-key" }).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toBe("Upstream failed");
		expect(message.usage).toStrictEqual(unreportedUsage);
	});

	it("errors when no API key is provided", async () => {
		const model = createModel("http://127.0.0.1:1/v1");

		const message = await stream(model, normalizeContext(context)).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("No API key provided");
	});

	it("errors when the stream ends without a terminal event", async () => {
		const { baseUrl } = await startServer({
			events: [
				{ type: "start" },
				{ type: "text_start", contentIndex: 0 },
				{ type: "text_delta", contentIndex: 0, delta: "partial" },
			],
		});
		const model = createModel(baseUrl);

		const message = await stream(model, normalizeContext(context), { apiKey: "test-key" }).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("stream ended without a terminal event");
	});
});

describe("nanopi-messages api registration", () => {
	it("is registered as a builtin api provider", async () => {
		const { getApiProvider } = await import("../src/compat.ts");
		expect(getApiProvider("nanopi-messages")).toBeDefined();
	});

	it("is a known api usable on models", () => {
		const api: Api = "nanopi-messages";
		expect(api).toBe("nanopi-messages");
	});
});
