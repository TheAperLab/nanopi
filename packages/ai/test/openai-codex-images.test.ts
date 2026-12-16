/**
 * Codex hosted image generation through the Responses `image_generation` tool.
 *
 * Drives the image API with a stubbed fetch so the tests cover the request
 * shape (auth, session headers, hosted tool) and the streaming response
 * decoding without a live ChatGPT OAuth session.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { generateImages } from "../src/api/openai-codex-images.ts";
import type { ImageModel, ImagesContext } from "../src/types.ts";

const model: ImageModel<"openai-codex-images"> = {
	type: "image",
	id: "gpt-image-1",
	name: "GPT Image 1 (Codex)",
	api: "openai-codex-images",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	input: ["text", "image"],
	output: ["image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

const context: ImagesContext = { input: [{ type: "text", text: "a red fox" }] };
const identity = { sessionId: "session-1", threadId: "thread-1" };

function token(accountId = "acct-1"): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
	).toString("base64");
	return `header.${payload}.signature`;
}

function sse(events: unknown[], status = 200): Response {
	const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
}

const done = (
	result = "ZmFrZS1wbmc=",
	details: { cached_tokens?: number | null; cache_write_tokens?: number } = { cached_tokens: 2 },
	id = "resp-1",
) =>
	sse([
		{ type: "response.output_item.done", item: { type: "image_generation_call", status: "completed", result } },
		{
			type: "response.completed",
			response: {
				id,
				status: "completed",
				output: [{ type: "image_generation_call", status: "completed", result }],
				usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30, input_tokens_details: details },
			},
		},
	]);

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("Codex hosted image generation", () => {
	it("posts a streaming hosted image request with Codex session headers", async () => {
		let url = "";
		let init: RequestInit | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string | URL, options?: RequestInit) => {
				url = String(input);
				init = options;
				return done();
			}),
		);

		const output = await generateImages(model, context, { apiKey: token(), codexRequestIdentity: identity });

		expect(output.stopReason).toBe("stop");
		expect(output.responseId).toBe("resp-1");
		expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
		const headers = new Headers(init?.headers);
		expect(headers.get("authorization")).toBe(`Bearer ${token()}`);
		expect(headers.get("chatgpt-account-id")).toBe("acct-1");
		expect(headers.get("session-id")).toBe("session-1");
		expect(headers.get("thread-id")).toBe("thread-1");
		expect(headers.has("x-openai-internal-codex-responses-lite")).toBe(false);
		expect(headers.get("accept")).toBe("text/event-stream");
		expect(headers.get("OpenAI-Beta")).toBeNull();
		const body = JSON.parse(String(init?.body));
		expect(body.model).toBe("gpt-6.1-sol");
		expect(body.model).not.toBe("gpt-image-1");
		expect(body.stream).toBe(true);
		expect(body).not.toHaveProperty("reasoning");
		expect(body.parallel_tool_calls).toBe(false);
		expect(body.instructions).toMatch(/image generator/);
		expect(body.tools).toEqual([{ type: "image_generation", action: "generate", output_format: "webp" }]);
		expect(body.tool_choice).toEqual({ type: "image_generation" });
		expect(body.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "a red fox" }] }]);
		expect(output.output).toEqual([{ type: "image", mimeType: "image/webp", data: "ZmFrZS1wbmc=" }]);
	});

	it("generates a session identity when none is supplied", async () => {
		let init: RequestInit | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: string | URL, options?: RequestInit) => {
				init = options;
				return done();
			}),
		);
		const output = await generateImages(model, context, { apiKey: token() });
		expect(output.stopReason).toBe("stop");
		const headers = new Headers(init?.headers);
		expect(headers.get("session-id")).toMatch(/^[0-9a-f-]{36}$/);
		expect(headers.get("thread-id")).toBe(headers.get("session-id"));
	});

	it("uses the caller's chat model as the hosted tool carrier", async () => {
		let init: RequestInit | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: string | URL, options?: RequestInit) => {
				init = options;
				return done();
			}),
		);

		const output = await generateImages(model, context, {
			apiKey: token(),
			codexRequestIdentity: identity,
			carrierModel: { provider: "openai-codex", id: "gpt-6.1-sol" },
		});

		expect(output.stopReason).toBe("stop");
		const body = JSON.parse(String(init?.body));
		expect(body.model).toBe("gpt-6.1-sol");
	});

	it("ignores a carrier from a different provider", async () => {
		let init: RequestInit | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: string | URL, options?: RequestInit) => {
				init = options;
				return done();
			}),
		);

		await generateImages(model, context, {
			apiKey: token(),
			codexRequestIdentity: identity,
			carrierModel: { provider: "openrouter", id: "some/image-model" },
		});

		const body = JSON.parse(String(init?.body));
		expect(body.model).toBe("gpt-6.1-sol");
	});

	it("sends an edit action and a concrete size for image inputs", async () => {
		let init: RequestInit | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: string | URL, options?: RequestInit) => {
				init = options;
				return done();
			}),
		);
		await generateImages(
			model,
			{
				input: [
					{ type: "text", text: "change this" },
					{ type: "image", mimeType: "image/png", data: "aGVsbG8=" },
				],
			},
			{ apiKey: token(), codexRequestIdentity: identity, aspectRatio: "16:9" },
		);
		const body = JSON.parse(String(init?.body));
		expect(body.tools[0]).toMatchObject({ action: "edit", output_format: "webp", size: "1536x1024" });
	});

	it.each([
		{ label: "hits", details: { cached_tokens: 2 }, input: 8, read: 2, write: 0, reported: true, unknown: 0 },
		{ label: "zero hits", details: { cached_tokens: 0 }, input: 10, read: 0, write: 0, reported: true, unknown: 0 },
		{
			label: "no split",
			details: { cached_tokens: null },
			input: 10,
			read: 0,
			write: 0,
			reported: false,
			unknown: 10,
		},
		{
			label: "writes only",
			details: { cache_write_tokens: 2 },
			input: 8,
			read: 0,
			write: 2,
			reported: true,
			unknown: 8,
		},
	])("decodes the base64 image and usage with $label", async ({ details, input, read, write, reported, unknown }) => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => done("aGVsbG8=", details)),
		);
		const cost = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 };
		const output = await generateImages({ ...model, cost }, context, {
			apiKey: token(),
			codexRequestIdentity: identity,
		});
		expect(output.output).toEqual([{ type: "image", mimeType: "image/webp", data: "aGVsbG8=" }]);
		expect(output.usage).toMatchObject({
			input,
			output: 20,
			cacheRead: read,
			cacheWrite: write,
			totalTokens: 30,
			cacheReported: reported,
			cacheUnknown: unknown,
		});
		expect(output.usage?.cost.total).toBeCloseTo((input + 40 + read * 0.1 + write * 0.2) / 1_000_000, 12);
	});

	it("falls back to a JSON body without treating it as SSE", async () => {
		const json = JSON.stringify({
			id: "resp-json",
			status: "completed",
			output: [{ type: "image_generation_call", status: "completed", result: "anNvbg==" }],
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(json, { status: 200, headers: { "content-type": "application/json" } })),
		);
		const output = await generateImages(model, context, { apiKey: token(), codexRequestIdentity: identity });
		expect(output.stopReason).toBe("stop");
		expect(output.responseId).toBe("resp-json");
		expect(output.output).toEqual([{ type: "image", mimeType: "image/webp", data: "anNvbg==" }]);
	});

	// Follow-up to #1017: Codex can return SSE without the event-stream content type.
	it.each([
		{ label: "no content type", headers: undefined },
		{ label: "a JSON content type", headers: { "content-type": "application/json" } },
	])("collects the image from an SSE response with $label", async ({ headers }) => {
		const result = "aW1hZ2U=";
		const events = [
			{ type: "response.output_item.done", item: { type: "image_generation_call", result } },
			{ type: "response.completed", response: { id: "resp-mislabeled", output: [] } },
		];
		const body = events.map((event) => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join("");
		const output = await generateImages(model, context, {
			apiKey: token(),
			fetch: async () => new Response(new TextEncoder().encode(body), { headers }),
		});
		expect(output.stopReason).toBe("stop");
		expect(output.responseId).toBe("resp-mislabeled");
		expect(output.output).toEqual([{ type: "image", mimeType: "image/webp", data: result }]);
	});

	it("returns a provider error when the hosted tool returns no image", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				sse([{ type: "response.completed", response: { status: "completed", output: [{ type: "message" }] } }]),
			),
		);
		const output = await generateImages(model, context, { apiKey: token(), codexRequestIdentity: identity });
		expect(output.stopReason).toBe("error");
		expect(output.errorMessage).toMatch(/no image/i);
	});

	it("surfaces an in-band SSE error as the backend message without an HTTP prefix", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => sse([{ type: "error", error: { message: "quota reached" } }])),
		);
		const output = await generateImages(model, context, { apiKey: token(), codexRequestIdentity: identity });
		expect(output.stopReason).toBe("error");
		expect(output.errorMessage).toBe("Codex image generation failed with quota reached");
		expect(output.errorMessage).not.toMatch(/HTTP 200/);
	});

	it("surfaces a response.failed error without an HTTP prefix", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				sse([{ type: "response.failed", response: { status: "failed", error: { message: "tool rejected" } } }]),
			),
		);
		const output = await generateImages(model, context, { apiKey: token(), codexRequestIdentity: identity });
		expect(output.stopReason).toBe("error");
		expect(output.errorMessage).toBe("Codex image generation failed with tool rejected");
		expect(output.errorMessage).not.toMatch(/HTTP 200/);
	});

	// Follow-up to #1017: Responses Lite rejects the hosted image_generation tool.
	it.each([
		{ source: "model", modelHeaders: { "x-openai-internal-codex-responses-lite": "true" } },
		{ source: "caller", requestHeaders: { "X-OpenAI-Internal-Codex-Responses-Lite": "true" } },
	])("strips the Lite header supplied by the $source on image requests", async ({ modelHeaders, requestHeaders }) => {
		const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			return headers.has("x-openai-internal-codex-responses-lite")
				? Response.json({ error: { message: "Responses Lite only supports function tools" } }, { status: 400 })
				: done();
		});
		const output = await generateImages({ ...model, headers: modelHeaders }, context, {
			apiKey: token(),
			headers: requestHeaders,
			fetch,
		});
		expect(output.stopReason).toBe("stop");
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("surfaces the raw body of an HTTP 400 without retrying", async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ detail: "bad tool config" }), { status: 400 }));
		vi.stubGlobal("fetch", fetchMock);
		const output = await generateImages(model, context, {
			apiKey: token(),
			codexRequestIdentity: identity,
			maxRetries: 3,
		});
		expect(output.stopReason).toBe("error");
		expect(output.errorMessage).toMatch(/HTTP 400/);
		expect(output.errorMessage).toMatch(/bad tool config/);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("parses all SSE events delivered in a single chunk", async () => {
		const results = ["YT==", "Yg==", "Yw=="];
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				sse([
					...results.map((result) => ({
						type: "response.output_item.done",
						item: { type: "image_generation_call", result },
					})),
					{
						type: "response.completed",
						response: { id: "resp-multi", status: "completed", output: [] },
					},
				]),
			),
		);
		const output = await generateImages(model, context, { apiKey: token(), codexRequestIdentity: identity });
		expect(output.stopReason).toBe("stop");
		expect(output.responseId).toBe("resp-multi");
		expect(output.output).toEqual(results.map((result) => ({ type: "image", mimeType: "image/webp", data: result })));
	});

	it("collects images from output_item.done when completed has none", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				sse([
					{ type: "response.output_item.done", item: { type: "image_generation_call", result: "ZmFrZQ==" } },
					{ type: "response.completed", response: { id: "resp-fallback", status: "completed", output: [] } },
				]),
			),
		);
		const output = await generateImages(model, context, { apiKey: token(), codexRequestIdentity: identity });
		expect(output.stopReason).toBe("stop");
		expect(output.output).toEqual([{ type: "image", mimeType: "image/webp", data: "ZmFrZQ==" }]);
	});

	it("returns an aborted result when the signal is already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: string | URL, options?: RequestInit) => {
				(options?.signal as AbortSignal | undefined)?.throwIfAborted?.();
				return done();
			}),
		);
		const output = await generateImages(model, context, {
			apiKey: token(),
			codexRequestIdentity: identity,
			signal: controller.signal,
		});
		expect(output.stopReason).toBe("aborted");
	});
});

describe("Codex provider image catalog", () => {
	it("exposes the image model through the codex provider and dispatches to the hosted api", async () => {
		const { InMemoryCredentialStore } = await import("../src/auth/credential-store.ts");
		const { builtinModels } = await import("../src/providers/all.ts");
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("openai-codex", async () => ({
			type: "oauth",
			access: token(),
			refresh: "refresh",
			expires: Date.now() + 60 * 60 * 1000,
		}));
		const models = builtinModels({ credentials });

		const imageModels = models.getModelsOfType("image", "openai-codex");
		expect(imageModels.some((m) => m.api === "openai-codex-images" && m.id === "gpt-image-1")).toBe(true);

		vi.stubGlobal(
			"fetch",
			vi.fn(async () => done("cHJvdmlkZXI=")),
		);
		const painter = models.getModelOfType("image", "openai-codex", "gpt-image-1")!;
		const result = await models.generateImages(painter, context);
		expect(result.stopReason).toBe("stop");
		expect(result.output).toEqual([{ type: "image", mimeType: "image/webp", data: "cHJvdmlkZXI=" }]);
	});
});
