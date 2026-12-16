import { beforeEach, describe, expect, it, vi } from "vitest";
import { completeSimple } from "../src/compat.ts";
import type { Model } from "../src/types.ts";

const mockState = vi.hoisted(() => ({
	chunks: [] as unknown[],
}));

vi.mock("openai", () => {
	class FakeOpenAI {
		chat = {
			completions: {
				create: () => {
					const stream = {
						async *[Symbol.asyncIterator]() {
							for (const chunk of mockState.chunks) yield chunk;
						},
					};
					const promise = Promise.resolve(stream) as Promise<typeof stream> & {
						withResponse: () => Promise<{
							data: typeof stream;
							response: { status: number; headers: Headers };
						}>;
					};
					promise.withResponse = async () => ({
						data: stream,
						response: { status: 200, headers: new Headers({ "x-request-id": "req-1" }) },
					});
					return promise;
				},
			},
		};
	}
	return { default: FakeOpenAI };
});

function openRouterModel(provider = "openrouter"): Model<"openai-completions"> {
	return {
		id: "openrouter/auto",
		name: "OpenRouter Auto",
		api: "openai-completions",
		provider,
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
	};
}

describe("openai-completions provider stream events", () => {
	beforeEach(() => {
		mockState.chunks = [];
	});

	// Regression test for #9784.
	it("exposes provider chunks including OpenRouter metadata", async () => {
		const firstChunk = {
			id: "chatcmpl-1",
			model: "anthropic/claude-sonnet-4.6",
			choices: [{ index: 0, delta: { content: "hello" } }],
		};
		const finalChunk = {
			id: "chatcmpl-1",
			model: "anthropic/claude-sonnet-4.6",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: {
				prompt_tokens: 10,
				completion_tokens: 2,
				total_tokens: 12,
				cost: 0.0012,
				is_byok: false,
			},
			openrouter_metadata: { strategy: "direct", region: "iad" },
		};
		mockState.chunks = [firstChunk, finalChunk];
		const events: unknown[] = [];

		const message = await completeSimple(
			openRouterModel(),
			{ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
			{
				apiKey: "test",
				onProviderStreamEvent: (data) => {
					events.push(data);
				},
			},
		);

		expect(message.content).toEqual([{ type: "text", text: "hello" }]);
		expect(events).toEqual([firstChunk, finalChunk]);
		expect(message.usage).toMatchObject({ input: 10, cacheRead: 0, cacheReported: false, cacheUnknown: 10 });
	});

	it.each([
		[
			"usage-only",
			"detailed counts take precedence over both aliases",
			{
				prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 4 },
				prompt_cache_hit_tokens: 30,
				cached_tokens: 40,
			},
			20,
			4,
			"read",
		],
		[
			"usage-only",
			"a detailed zero takes precedence over both aliases",
			{ prompt_tokens_details: { cached_tokens: 0 }, prompt_cache_hit_tokens: 30, cached_tokens: 40 },
			0,
			0,
			"read",
		],
		[
			"choice.usage",
			"prompt_cache_hit_tokens follows a null detailed count",
			{ prompt_tokens_details: { cached_tokens: null }, prompt_cache_hit_tokens: 30, cached_tokens: 40 },
			30,
			0,
			"read",
		],
		[
			"choice.usage",
			"a zero prompt_cache_hit_tokens takes precedence over the top-level count",
			{ prompt_cache_hit_tokens: 0, cached_tokens: 40 },
			0,
			0,
			"read",
		],
		[
			"usage-only",
			"top-level cached_tokens follows null earlier aliases",
			{ prompt_tokens_details: null, prompt_cache_hit_tokens: null, cached_tokens: 40 },
			40,
			0,
			"read",
		],
		["usage-only", "an explicit top-level zero", { cached_tokens: 0 }, 0, 0, "read"],
		["choice.usage", "writes without reads", { prompt_tokens_details: { cache_write_tokens: 4 } }, 0, 4, "write"],
		["usage-only", "zero writes without reads", { prompt_tokens_details: { cache_write_tokens: 0 } }, 0, 0, "write"],
		[
			"usage-only",
			"null writes without reads",
			{ prompt_tokens_details: { cache_write_tokens: null } },
			0,
			0,
			"none",
		],
		[
			"usage-only",
			"writes with null reads",
			{
				prompt_tokens_details: { cached_tokens: null, cache_write_tokens: 4 },
				prompt_cache_hit_tokens: null,
				cached_tokens: null,
			},
			0,
			4,
			"write",
		],
	] as const)("classifies cache usage in %s: %s", async (source, _case, fields, cacheRead, cacheWrite, reported) => {
		const usage = { prompt_tokens: 100, completion_tokens: 5, ...fields };
		const choice = { index: 0, delta: { content: "done" }, finish_reason: "stop" };
		mockState.chunks =
			source === "choice.usage"
				? [{ choices: [{ ...choice, usage }], usage: null }]
				: [{ choices: [choice] }, { choices: [], usage }];

		const model = { ...openRouterModel(), cost: { input: 3, output: 6, cacheRead: 1, cacheWrite: 4 } };
		const message = await completeSimple(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
			{ apiKey: "test" },
		);

		const input = 100 - cacheRead - cacheWrite;
		expect(message.stopReason).toBe("stop");
		expect(message.usage).toMatchObject({
			input,
			output: 5,
			cacheRead,
			cacheWrite,
			cacheReported: reported !== "none",
			cacheUnknown: reported === "read" ? 0 : input,
			totalTokens: 105,
		});
		expect(message.usage.cost.total).toBeCloseTo((3 * input + 6 * 5 + cacheRead + 4 * cacheWrite) / 1_000_000, 12);
	});

	// Regression test for #9980.
	it("uses OpenRouter's reported total without double-counting non-BYOK upstream cost", async () => {
		mockState.chunks = [
			{
				id: "chatcmpl-cost",
				model: "openrouter/auto",
				choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }],
				// These billing fields were captured from a production OpenRouter stream
				// even though the OpenAI SDK omits them from CompletionUsage.
				usage: {
					prompt_tokens: 100,
					completion_tokens: 20,
					cost: 0.004,
					is_byok: false,
					cost_details: { upstream_inference_cost: 0.003 },
				},
			},
		];

		const message = await completeSimple(
			openRouterModel("openrouter-work"),
			{ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
			{ apiKey: "test" },
		);

		expect(message.usage.cost).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.004 });
	});

	it("includes upstream inference cost for OpenRouter BYOK requests", async () => {
		mockState.chunks = [
			{
				id: "chatcmpl-byok",
				model: "openrouter/auto",
				choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }],
				usage: {
					prompt_tokens: 100,
					completion_tokens: 20,
					cost: 0.0002,
					is_byok: true,
					cost_details: { upstream_inference_cost: 0.003 },
				},
			},
		];

		const message = await completeSimple(
			openRouterModel(),
			{ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
			{ apiKey: "test" },
		);

		expect(message.usage.cost.total).toBeCloseTo(0.0032, 10);
	});
});
