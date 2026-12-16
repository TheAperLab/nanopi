import { describe, expect, it } from "vitest";
import type { CloudTurn } from "../src/cloud/chat.ts";
import { countCloudContext, formatCloudContextReport, pickModelLimits } from "../src/cloud/context.ts";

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
		expect(report).toContain("Last turn: 16.0k prompt (12.0k input + 4.0k cache read) · 800 output");
		expect(report).toContain("Model: gpt-5");
		expect(report).toContain("Session turns with usage: 2 · total 12.9k input · 900 output · 4.0k cache read");
		expect(report).toContain("only the local /context");
	});

	it("counts a fully cached prompt as full usage instead of only the uncached input", () => {
		const counted = countCloudContext(new Map([turn("a", { input: 300, output: 200, cacheRead: 190_000 })]));
		const report = formatCloudContextReport(counted, { maxContextWindow: 200_000 });
		expect(report).toContain("190k / 200k tokens (95.2%)");
		expect(report).toContain("Last turn: 190k prompt (300 input + 190k cache read) · 200 output");
	});

	it("leaves the cache read out of the last-turn line when the host reported none", () => {
		const counted = countCloudContext(new Map([turn("a", { input: 1_000, output: 10, cacheRead: 0 })]));
		expect(formatCloudContextReport(counted, { maxContextWindow: 100_000 })).toContain(
			"Last turn: 1.0k prompt (1.0k input) · 10 output",
		);
	});

	it("falls back to the prompt allowance and says so when no window is advertised", () => {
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
});
