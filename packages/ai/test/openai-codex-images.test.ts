/**
 * Codex hosted image generation through the Responses `image_generation` tool.
 *
 * Drives the image API with a stubbed fetch so the tests cover the request
 * shape (auth, account header, hosted tool) and the response decoding without
 * a live ChatGPT OAuth session.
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

function token(accountId = "acct-1"): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
	).toString("base64");
	return `header.${payload}.signature`;
}

const done = (
	result = "ZmFrZS1wbmc=",
	details: { cached_tokens?: number | null; cache_write_tokens?: number } = { cached_tokens: 2 },
) =>
	new Response(
		JSON.stringify({
			id: "resp-1",
			status: "completed",
			output: [{ type: "image_generation_call", status: "completed", result }],
			usage: {
				input_tokens: 10,
				output_tokens: 20,
				total_tokens: 30,
				input_tokens_details: details,
			},
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("Codex hosted image generation", () => {
	it("posts a hosted image_generation tool request with account auth and a chat model", async () => {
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

		const output = await generateImages(model, context, { apiKey: token() });

		expect(output.stopReason).toBe("stop");
		expect(output.responseId).toBe("resp-1");
		expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
		const headers = new Headers(init?.headers);
		expect(headers.get("authorization")).toBe(`Bearer ${token()}`);
		expect(headers.get("chatgpt-account-id")).toBe("acct-1");
		expect(headers.get("OpenAI-Beta")).toBe("responses=experimental");
		const body = JSON.parse(String(init?.body));
		expect(body.model).toBe("gpt-6.1-sol");
		expect(body.model).not.toBe("gpt-image-1");
		expect(body.tools).toEqual([{ type: "image_generation" }]);
		expect(body.tool_choice).toEqual({ type: "image_generation" });
		expect(body.stream).toBe(false);
		expect(body.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "a red fox" }] }]);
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
			carrierModel: { provider: "openrouter", id: "some/image-model" },
		});

		const body = JSON.parse(String(init?.body));
		expect(body.model).toBe("gpt-6.1-sol");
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
		const output = await generateImages({ ...model, cost }, context, { apiKey: token() });
		expect(output.output).toEqual([{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }]);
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

	it("returns a provider error when the hosted tool returns no image", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(JSON.stringify({ id: "resp-2", status: "completed", output: [{ type: "message" }] }), {
						status: 200,
					}),
			),
		);
		const output = await generateImages(model, context, { apiKey: token() });
		expect(output.stopReason).toBe("error");
		expect(output.errorMessage).toMatch(/no image/i);
	});

	it("surfaces the backend error message on a failed request", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(JSON.stringify({ error: { message: "quota reached" } }), {
						status: 429,
					}),
			),
		);
		const output = await generateImages(model, context, { apiKey: token() });
		expect(output.stopReason).toBe("error");
		expect(output.errorMessage).toMatch(/quota reached/);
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
		const output = await generateImages(model, context, { apiKey: token(), signal: controller.signal });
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
		expect(result.output).toEqual([{ type: "image", mimeType: "image/png", data: "cHJvdmlkZXI=" }]);
	});
});
