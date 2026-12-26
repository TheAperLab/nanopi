import { describe, expect, it } from "vitest";
import type { CloudTurn } from "../src/cloud/chat.ts";
import {
	cloudContextDialogData,
	countCloudContext,
	formatCloudContextReport,
	pickModelLimits,
} from "../src/cloud/context.ts";
import { cloudTokenStatsReport } from "../src/cloud/usage.ts";

const turn = (id: string, usage?: CloudTurn["usage"], model?: string): [string, CloudTurn] => [
	id,
	{ id, prompt: "hi", parts: new Map(), usage, model },
];

describe("cloud /context report", () => {
	it("says nothing is measured before the host reports usage", () => {
		const counted = countCloudContext(new Map([turn("a")]));
		expect(counted.turns).toBe(0);
		expect(formatCloudContextReport(counted, { maxContextWindow: 200_000 })).toMatch(/^No token usage/);
	});

	it("compares the latest turn's prompt, cache reads included, with the advertised context window", () => {
		const counted = countCloudContext(
			new Map([
				turn("a", { input: 900, output: 100, cacheRead: 0 }),
				turn("b", { input: 12_000, output: 800, cacheRead: 4_000, model: "gpt-5" }, "auto"),
			]),
		);
		const report = formatCloudContextReport(counted, { maxContextWindow: 200_000 });
		expect(report).toContain("16.0k / 200k tokens (8.0%)");
		expect(report).toContain("Model: gpt-5");
		expect(report).toContain("reported under /status");
		expect(report).not.toContain("16.8k");
	});

	it("uses the host's context breakdown when it is reported instead of estimating from usage", () => {
		const counted = countCloudContext(
			new Map([
				turn("a", {
					input: 900,
					output: 100,
					cacheRead: 4_000,
					model: "gpt-5",
					context: {
						currentTokens: 32_000,
						tokenLimit: 128_000,
						systemTokens: 3_000,
						conversationTokens: 25_000,
						toolDefinitionsTokens: 4_000,
					},
				}),
			]),
		);
		const report = formatCloudContextReport(counted, { maxContextWindow: 200_000 });
		expect(report).toContain("32.0k / 128k tokens (25.0%)");
		expect(report).toContain("3.0k system · 25.0k conversation · 4.0k tools");
	});

	it("falls back to the prompt allowance when no window is advertised", () => {
		const counted = countCloudContext(new Map([turn("a", { input: 1_000, output: 10, cacheRead: 0 })]));
		expect(formatCloudContextReport(counted, { maxPromptTokens: 100_000 })).toContain("1.0k / 100k tokens");
		expect(formatCloudContextReport(counted, undefined)).toContain("did not report a context window limit");
	});

	it("picks the limits for the reporting model, or the only advertised entry", () => {
		const limits = new Map([
			["small", { maxContextWindow: 128_000 }],
			["large", { maxContextWindow: 1_000_000 }],
		]);
		expect(pickModelLimits(limits, "large")).toEqual({ maxContextWindow: 1_000_000 });
		expect(pickModelLimits(limits, "not-advertised")).toBeUndefined();
		const single = new Map([["large", { maxContextWindow: 1_000_000 }]]);
		expect(pickModelLimits(single, "routed-to-large")).toEqual({ maxContextWindow: 1_000_000 });
	});

	it("dialog shows only the prompt footprint, never output, when no host breakdown exists", () => {
		const counted = countCloudContext(new Map([turn("a", { input: 12_000, output: 800, cacheRead: 4_000 })]));
		const data = cloudContextDialogData(counted, { maxContextWindow: 200_000 });
		expect(data.used).toBe(16_000);
		expect(data.contextWindow).toBe(200_000);
		expect(data.parts.map((part) => part.label)).toEqual(["Prompt", "Free space"]);
		expect(data.parts[1]?.tokens).toBe(184_000);
	});

	it("dialog shows the host breakdown when present", () => {
		const counted = countCloudContext(
			new Map([
				turn("a", {
					input: 900,
					output: 100,
					cacheRead: 4_000,
					context: {
						currentTokens: 32_000,
						tokenLimit: 128_000,
						systemTokens: 3_000,
						conversationTokens: 25_000,
						toolDefinitionsTokens: 4_000,
					},
				}),
			]),
		);
		const data = cloudContextDialogData(counted, { maxContextWindow: 200_000 });
		expect(data.used).toBe(32_000);
		expect(data.contextWindow).toBe(128_000);
		expect(data.parts.map((part) => part.label)).toEqual(["System", "Conversation", "Tools", "Free space"]);
		expect(data.parts[3]?.tokens).toBe(96_000);
	});

	it.each([undefined, 12_000])("accounts for unattributed host usage (system tokens: %s)", (systemTokens) => {
		const counted = countCloudContext(
			new Map([
				turn("a", {
					input: 50_000,
					output: 0,
					cacheRead: 0,
					context: { currentTokens: 50_000, tokenLimit: 100_000, systemTokens },
				}),
			]),
		);
		const { used, contextWindow, parts } = cloudContextDialogData(counted, undefined);
		expect(used).toBe(50_000);
		expect(parts.slice(-2)).toEqual([
			{ label: "Unattributed", tokens: 50_000 - (systemTokens ?? 0), color: "customMessageLabel" },
			{ label: "Free space", tokens: 50_000, color: "dim" },
		]);
		expect(parts.reduce((sum, part) => sum + part.tokens, 0)).toBe(contextWindow);
	});
});

describe("cloud /status token statistics", () => {
	it("reports per-turn input, output, and cache read totals", () => {
		const counted = countCloudContext(
			new Map([
				turn("a", { input: 1_200, output: 80, cacheRead: 400, model: "gpt-5" }),
				turn("b", { input: 300, output: 20, cacheRead: 100, model: "gpt-5" }),
			]),
		);
		const report = cloudTokenStatsReport(counted);
		expect(report).toContain("2,100 tokens across 2 turns");
		expect(report).toContain("Input: 1,500");
		expect(report).toContain("Output: 100");
		expect(report).toContain("Cache read: 500");
		expect(report).toContain("Model: gpt-5");
	});

	it("says nothing is measured before the host reports usage", () => {
		expect(cloudTokenStatsReport(countCloudContext(new Map([turn("a")])))).toMatch(/^No token usage/);
	});
});
