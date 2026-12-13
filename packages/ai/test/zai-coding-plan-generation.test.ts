import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Model } from "../src/types.ts";

const variants = [
	{
		provider: "zai",
		source: "zai-coding-plan",
		baseUrl: "https://api.z.ai/api/coding/paas/v4",
		sourceCost: { input: 2, output: 6, cache_read: 0.2, cache_write: 2.5 },
		expectedCost: { input: 2, output: 6, cacheRead: 0.2, cacheWrite: 2.5 },
	},
	{
		provider: "zai-coding-cn",
		source: "zhipuai-coding-plan",
		baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
		sourceCost: { input: 3, output: 9, cache_read: 0.3, cache_write: 3.75 },
		expectedCost: { input: 3, output: 9, cacheRead: 0.3, cacheWrite: 3.75 },
	},
] as const;
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
let fixtureRoot: string | undefined;
let models: Record<string, Record<string, Model<"openai-completions">>>;

beforeAll(() => {
	const root = mkdtempSync(join(tmpdir(), "nanopi-zai-coding-generation-"));
	fixtureRoot = root;
	const preloadPath = join(root, "mock-catalog.mjs");
	const outputPath = join(root, "catalog");
	const apiCost = { input: 1, output: 4, cache_read: 0.1, cache_write: 1.25 };
	const sourceZeroCost = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
	const glm52Reasoning = {
		tool_call: true,
		reasoning: true,
		reasoning_options: [{ type: "effort", values: ["high", "max"] }],
	};
	// Synthetic IDs and conflicting regional prices keep matching/fallback coverage
	// independent of changes to the live catalog, including newly published prices.
	const catalog = {
		zai: {
			api: "https://api.z.ai/api/paas/v4",
			models: {
				"glm-5.2": { id: "glm-5.2", tool_call: true, cost: apiCost },
				"glm-5.3": { id: "glm-5.3", tool_call: true, cost: apiCost },
				"glm-fixture": { id: "glm-fixture", tool_call: true, cost: apiCost },
				"glm-fixture-zero": { id: "glm-fixture-zero", tool_call: true, cost: apiCost },
				"glm-fixture-no-api-cost": { id: "glm-fixture-no-api-cost", tool_call: true },
				"glm-fixture-priced-highspeed": {
					id: "glm-fixture-priced-highspeed",
					tool_call: true,
					cost: apiCost,
				},
				"glm-fixture-zero-api": { id: "glm-fixture-zero-api", tool_call: true, cost: sourceZeroCost },
			},
		},
		zhipuai: {
			api: "https://open.bigmodel.cn/api/paas/v4",
			models: {
				"glm-fixture": {
					id: "glm-fixture",
					tool_call: true,
					cost: { input: 5, output: 15, cache_read: 0.5, cache_write: 6.25 },
				},
			},
		},
		...Object.fromEntries(
			variants.map(({ source, sourceCost }) => [
				source,
				{
					models: {
						"glm-5.2": { id: "glm-5.2", ...glm52Reasoning },
						"glm-5.2-highspeed": {
							id: "glm-5.2-highspeed",
							...glm52Reasoning,
							cost: sourceZeroCost,
						},
						"glm-5.3-highspeed": { id: "glm-5.3-highspeed", tool_call: true, cost: sourceZeroCost },
						...Object.fromEntries(
							[
								"glm-fixture",
								"glm-fixture-plan-only",
								"glm-fixture-no-api-cost",
								"glm-fixture-highspeed",
								"glm-fixture-priced-highspeed",
								"glm-fixture-zero-api",
							].map((id) => [id, { id, tool_call: true, cost: sourceCost }]),
						),
						"glm-fixture-zero-highspeed": {
							id: "glm-fixture-zero-highspeed",
							tool_call: true,
							cost: sourceZeroCost,
						},
						"glm-fixture-no-cost": { id: "glm-fixture-no-cost", tool_call: true },
					},
				},
			]),
		),
	};
	writeFileSync(
		preloadPath,
		`const catalog = ${JSON.stringify(catalog)};\n` +
			`globalThis.fetch = async (input) => {\n` +
			`  const url = String(input);\n` +
			`  if (url === "https://models.dev/api.json") return Response.json(catalog);\n` +
			`  if (url === "https://models.dev/models.json?type=decision") return Response.json({ "typesafe/jev-latest": { name: "Jev", type: "decision" } });\n` +
			`  if (["https://openrouter.ai/api/v1/models", "https://openrouter.ai/api/v1/models?output_modalities=image", "https://openrouter.ai/api/v1/models?output_modalities=decisions", "https://ai-gateway.vercel.sh/v1/models"].includes(url)) return Response.json({ data: [] });\n` +
			`  throw new Error(\`Unexpected fetch: \${url}\`);\n` +
			`};\n`,
	);
	const result = spawnSync(
		process.execPath,
		[
			"--import",
			fileURLToPath(new URL("../../../ts-import.mjs", import.meta.url)),
			"--import",
			pathToFileURL(preloadPath).href,
			"scripts/generate-models.ts",
			"--json-only",
			"--json-output",
			outputPath,
			"--providers",
			"zai,zai-coding-cn",
		],
		{ cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", timeout: 10_000 },
	);
	expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
	expect(result.stderr).toBe("");
	models = JSON.parse(readFileSync(join(outputPath, "models.json"), "utf8")) as typeof models;
});

afterAll(() => {
	if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

it.each(["glm-5.2", "glm-5.2-highspeed"])("keeps the %s Coding Plan effort override", (id) => {
	const model = models.zai[id];
	expect(model.compat?.supportsReasoningEffort).toBe(true);
	expect(model.thinkingLevelMap).toEqual({
		off: "none",
		minimal: null,
		low: null,
		medium: null,
		high: "high",
		xhigh: null,
		max: "max",
	});
});

describe.each(variants)("$provider Coding Plan price generation", ({ provider, baseUrl, expectedCost }) => {
	it("prefers the exact international API price over plan and China API prices", () => {
		expect(models[provider]["glm-fixture"]).toMatchObject({
			id: "glm-fixture",
			provider,
			baseUrl,
			cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1.25 },
		});
	});

	it.each(["glm-fixture-plan-only", "glm-fixture-no-api-cost"])(
		"falls back to the regional plan price when the API price is missing for %s",
		(id) => {
			expect(models[provider][id].cost).toEqual(expectedCost);
		},
	);

	it("defaults to zero when neither API nor plan has a price", () => {
		expect(models[provider]["glm-fixture-no-cost"].cost).toEqual(zeroCost);
	});

	it("does not borrow the base model API price for a highspeed ID", () => {
		expect(models[provider]["glm-fixture-highspeed"].cost).toEqual(expectedCost);
	});

	it("preserves a zero highspeed plan price despite a paid base API model", () => {
		expect(models[provider]["glm-fixture-zero-highspeed"].cost).toEqual(zeroCost);
	});

	it.each(["glm-5.2-highspeed", "glm-5.3-highspeed"])("preserves the zero plan price for %s", (id) => {
		expect(models[provider][id].cost).toEqual(zeroCost);
	});

	it("uses a highspeed API price when that exact ID exists", () => {
		expect(models[provider]["glm-fixture-priced-highspeed"].cost).toEqual({
			input: 1,
			output: 4,
			cacheRead: 0.1,
			cacheWrite: 1.25,
		});
	});

	it("keeps an exact zero API price instead of falling back to a paid plan price", () => {
		expect(models[provider]["glm-fixture-zero-api"].cost).toEqual(zeroCost);
	});
});
