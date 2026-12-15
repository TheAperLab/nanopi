import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
/** The generator reads the repo-level buildconfig.json and its loader next to packages/. */
const repoBuildConfig = fileURLToPath(new URL("../../../buildconfig.json", import.meta.url));
const repoBuildModule = fileURLToPath(new URL("../../../scripts/buildconfig.mjs", import.meta.url));
const temporaryRoots: string[] = [];

afterEach(() => {
	for (const root of temporaryRoots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("strict model generation", () => {
	it("fails before mutating generated data when an Individual model loses tool support", () => {
		// The generator resolves buildconfig.json and its data through the script's
		// own location (`<repo>/packages/ai/scripts`), so the fixture keeps that
		// layout: a flatter one resolves outside the fixture.
		const fixtureRoot = mkdtempSync(join(tmpdir(), "nanopi-generate-models-"));
		temporaryRoots.push(fixtureRoot);
		const isolatedPackageRoot = join(fixtureRoot, "repo", "packages", "ai");
		mkdirSync(join(fixtureRoot, "repo", "scripts"), { recursive: true });
		mkdirSync(isolatedPackageRoot, { recursive: true });
		for (const entry of ["package.json", "scripts", "src"]) {
			cpSync(join(packageRoot, entry), join(isolatedPackageRoot, entry), { recursive: true });
		}
		cpSync(repoBuildConfig, join(fixtureRoot, "repo", "buildconfig.json"));
		cpSync(repoBuildModule, join(fixtureRoot, "repo", "scripts", "buildconfig.mjs"));
		const preloadPath = join(fixtureRoot, "mock-models-dev.mjs");
		const modelIds = [
			"deepseek-v4-flash-0731",
			"deepseek-v4-pro",
			"deepseek-v4-pro-0813",
			"glm-5.2",
			"qwen3.6-flash",
			"qwen3.7-max",
			"qwen3.7-plus",
			"qwen3.8-flash",
			"qwen3.8-max",
			"qwen3.8-max-preview",
			"qwen4-max",
		];
		const sourceModels = Object.fromEntries(
			modelIds.map((id) => [
				id,
				{
					id,
					name: id,
					tool_call: id !== "deepseek-v4-flash-0731",
				},
			]),
		);
		const catalog = { "alibaba-token-plan": { models: sourceModels } };
		writeFileSync(
			preloadPath,
			`const catalog = ${JSON.stringify(catalog)};\n` +
				`globalThis.fetch = async (input) => {\n` +
				`  if (String(input) === "https://models.dev/api.json") {\n` +
				`    return new Response(JSON.stringify(catalog), { status: 200 });\n` +
				`  }\n` +
				`  throw new Error(\`Unexpected fetch: \${String(input)}\`);\n` +
				`};\n`,
		);

		const generatedPaths = [
			"src/models.generated.ts",
			"src/providers/qwen-token-plan-individual.models.ts",
			"src/providers/data/qwen-token-plan-individual.json",
			"src/providers/data/.manifest.json",
		];
		const sourceBefore = generatedPaths.map((path) => readFileSync(join(packageRoot, path), "utf8"));
		const isolatedBefore = generatedPaths.map((path) => readFileSync(join(isolatedPackageRoot, path), "utf8"));

		const result = spawnSync(
			process.execPath,
			[
				"--import",
				fileURLToPath(new URL("../../../ts-import.mjs", import.meta.url)),
				"--import",
				pathToFileURL(preloadPath).href,
				"scripts/generate-models.ts",
				"--strict",
			],
			{
				cwd: isolatedPackageRoot,
				encoding: "utf8",
				timeout: 10_000,
			},
		);

		expect(result.status).toBe(1);
		expect(`${result.stdout}\n${result.stderr}`).toContain(
			"qwen-token-plan-individual model IDs do not match (missing: deepseek-v4-flash-0731)",
		);
		expect(generatedPaths.map((path) => readFileSync(join(isolatedPackageRoot, path), "utf8"))).toEqual(
			isolatedBefore,
		);
		expect(generatedPaths.map((path) => readFileSync(join(packageRoot, path), "utf8"))).toEqual(sourceBefore);
	});
});

describe("strict model generation fetch retries", () => {
	it("retries a transient TypeError from a catalog fetch", () => {
		const fixtureRoot = mkdtempSync(join(tmpdir(), "nanopi-generate-models-retry-"));
		temporaryRoots.push(fixtureRoot);
		const isolatedPackageRoot = join(fixtureRoot, "repo", "packages", "ai");
		mkdirSync(join(fixtureRoot, "repo", "scripts"), { recursive: true });
		mkdirSync(isolatedPackageRoot, { recursive: true });
		for (const entry of ["package.json", "scripts", "src"]) {
			cpSync(join(packageRoot, entry), join(isolatedPackageRoot, entry), { recursive: true });
		}
		cpSync(repoBuildConfig, join(fixtureRoot, "repo", "buildconfig.json"));
		cpSync(repoBuildModule, join(fixtureRoot, "repo", "scripts", "buildconfig.mjs"));
		const preloadPath = join(fixtureRoot, "mock-transient-fetch.mjs");
		const catalog = {
			"alibaba-token-plan": {
				models: {
					"qwen3.8-max": { id: "qwen3.8-max", tool_call: true },
				},
			},
		};
		writeFileSync(
			preloadPath,
			`const catalog = ${JSON.stringify(catalog)};\n` +
				`let failed = false;\n` +
				`globalThis.fetch = async (input) => {\n` +
				`  const url = String(input);\n` +
				`  if (url === "https://models.dev/api.json") {\n` +
				`    if (!failed) { failed = true; throw new TypeError("fetch failed"); }\n` +
				`    return new Response(JSON.stringify(catalog), { status: 200 });\n` +
				`  }\n` +
				`  if (url === "https://models.dev/models.json?type=decision") {\n` +
				`    return new Response(JSON.stringify({ "typesafe/jev-latest": { type: "decision", name: "Jev", modalities: { input: ["text"] } } }), { status: 200 });\n` +
				`  }\n` +
				`  if (url === "https://openrouter.ai/api/v1/models" || url.startsWith("https://openrouter.ai/api/v1/models?")) {\n` +
				`    return new Response(JSON.stringify({ data: [] }), { status: 200 });\n` +
				`  }\n` +
				`  if (url === "https://ai-gateway.vercel.sh/v1/models") {\n` +
				`    return new Response(JSON.stringify({ data: [] }), { status: 200 });\n` +
				`  }\n` +
				`  return new Response(JSON.stringify({ data: [] }), { status: 200 });\n` +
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
				"--strict",
			],
			{ cwd: isolatedPackageRoot, encoding: "utf8", timeout: 30_000 },
		);

		const output = `${result.stdout}\n${result.stderr}`;
		// The first fetch failed with a TypeError; with the retry the generator
		// parsed the second response and reached the strict model-ID check.
		// Without the retry it would abort at the TypeError instead.
		expect(output).toMatch(
			/Transient fetch error for https:\/\/models\.dev\/api\.json \(attempt 1\/\d+\); retrying in/,
		);
		expect(output).toContain("qwen-token-plan-individual model IDs do not match");
	});
});
