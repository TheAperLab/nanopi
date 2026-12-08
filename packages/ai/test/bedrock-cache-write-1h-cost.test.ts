import { describe, expect, it, vi } from "vitest";
import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import { getModel, normalizeContext } from "../src/compat.ts";

const mockState = vi.hoisted(() => ({ additionalUsage: {} as Record<string, unknown> }));

vi.mock("@aws-sdk/client-bedrock-runtime", () => {
	class BedrockRuntimeServiceException extends Error {}

	class BedrockRuntimeClient {
		middlewareStack = { add: () => undefined };

		async send(): Promise<unknown> {
			return {
				$metadata: { httpStatusCode: 200 },
				stream: (async function* () {
					yield { messageStart: { role: "assistant" } };
					yield {
						metadata: {
							usage: {
								inputTokens: 100,
								outputTokens: 5,
								...mockState.additionalUsage,
							},
						},
					};
					yield { messageStop: { stopReason: "end_turn" } };
				})(),
			};
		}
	}

	class ConverseStreamCommand {
		readonly input: unknown;
		constructor(input: unknown) {
			this.input = input;
		}
	}

	return {
		BedrockRuntimeClient,
		BedrockRuntimeServiceException,
		ConverseStreamCommand,
		StopReason: {
			END_TURN: "end_turn",
			STOP_SEQUENCE: "stop_sequence",
			MAX_TOKENS: "max_tokens",
			MODEL_CONTEXT_WINDOW_EXCEEDED: "model_context_window_exceeded",
			TOOL_USE: "tool_use",
		},
		CachePointType: { DEFAULT: "default" },
		CacheTTL: { FIVE_MINUTES: "5m", ONE_HOUR: "1h" },
		ConversationRole: { ASSISTANT: "assistant", USER: "user" },
		ImageFormat: { JPEG: "jpeg", PNG: "png", GIF: "gif", WEBP: "webp" },
		ToolResultStatus: { ERROR: "error", SUCCESS: "success" },
	};
});

const model = getModel("amazon-bedrock", "us.anthropic.claude-opus-4-8");
const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] });

describe("Bedrock 1h cache write cost", () => {
	it("prices the 1h cache details at 2x while preserving the total cache write", async () => {
		// Regression test for https://github.com/NekoSekaiMoe/nanopi/issues/9457
		mockState.additionalUsage = {
			totalTokens: 1_000_105,
			cacheWriteInputTokens: 1_000_000,
			cacheDetails: [
				{ ttl: "1h", inputTokens: 150_000 },
				{ ttl: "5m", inputTokens: 600_000 },
				{ ttl: "1h", inputTokens: 250_000 },
			],
		};
		const result = await streamBedrock(model, context, { cacheRetention: "none" }).result();

		expect(result.usage).toMatchObject({
			input: 100,
			output: 5,
			cacheRead: 0,
			cacheWrite: 1_000_000,
			cacheWrite1h: 400_000,
			cacheReported: true,
			cacheUnknown: 100,
			totalTokens: 1_000_105,
		});
		const expectedCacheWriteCost = (600_000 * model.cost.cacheWrite + 400_000 * model.cost.input * 2) / 1_000_000;
		expect(result.usage.cost.cacheWrite).toBeCloseTo(expectedCacheWriteCost, 10);
	});

	it.each([
		["reads", { cacheReadInputTokens: 10 }, 10, true, 0],
		["missing counters", {}, 0, false, 100],
		["null counters", { cacheReadInputTokens: null, cacheWriteInputTokens: null }, 0, false, 100],
		["explicit zero reads", { cacheReadInputTokens: 0 }, 0, true, 0],
		["only explicit zero writes", { cacheWriteInputTokens: 0 }, 0, true, 100],
	] as const)("reports cache usage with %s", async (_case, fields, cacheRead, cacheReported, cacheUnknown) => {
		mockState.additionalUsage = fields;
		const result = await streamBedrock(model, context, { cacheRetention: "none" }).result();

		expect(result.stopReason).toBe("stop");
		expect(result.usage).toMatchObject({
			input: 100,
			output: 5,
			cacheRead,
			cacheWrite: 0,
			cacheReported,
			cacheUnknown,
			totalTokens: 105 + cacheRead,
		});
		const rates = model.cost;
		expect(result.usage.cost.total).toBeCloseTo(
			(100 * rates.input + 5 * rates.output + cacheRead * rates.cacheRead) / 1_000_000,
			12,
		);
	});
});
