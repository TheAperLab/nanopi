import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Model } from "../src/types.ts";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
let fixtureRoot: string | undefined;
let openAiModels: Record<string, Model<"openai-responses">>;

beforeAll(() => {
	const root = mkdtempSync(join(tmpdir(), "nanopi-openai-retired-ids-"));
	fixtureRoot = root;
	const preloadPath = join(root, "mock-catalog.mjs");
	const outputPath = join(root, "catalog");
	// models.dev dropped these ids, which callers can still reference.
	const catalog = {
		openai: {
			models: {
				"gpt-5.5": { id: "gpt-5.5", tool_call: true, reasoning: true },
			},
		},
	};
	writeFileSync(
		preloadPath,
		`const catalog = ${JSON.stringify(catalog)};\n` +
			`globalThis.fetch = async (input) => {\n` +
			`  const url = String(input);\n` +
			`  if (url === "https://models.dev/api.json") return Response.json(catalog);\n` +
			`  if (url === "https://models.dev/models.json?type=decision") return Response.json({});\n` +
			`  if (url.startsWith("https://openrouter.ai/api/v1/models") || url === "https://ai-gateway.vercel.sh/v1/models") return Response.json({ data: [] });\n` +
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
			"openai",
		],
		{ cwd: packageRoot, encoding: "utf8", timeout: 15_000 },
	);
	expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
	openAiModels = JSON.parse(readFileSync(join(outputPath, "providers/openai.json"), "utf8")) as typeof openAiModels;
});

afterAll(() => {
	if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

// Regression: models.dev dropped the original GPT-5 ids; the generator keeps
// them so callers and tests referencing getModel("openai", id) still resolve.
describe("retired OpenAI model ids", () => {
	it.each(["gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-5-pro"] as const)(
		"keeps %s in the generated OpenAI catalog",
		(id) => {
			expect(openAiModels[id]).toMatchObject({
				id,
				provider: "openai",
				api: "openai-responses",
				reasoning: true,
				contextWindow: 400000,
				maxTokens: 128000,
			});
		},
	);

	it("omits reasoning effort for the restored ids that cannot send none", () => {
		for (const id of ["gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-5-pro"] as const) {
			expect(openAiModels[id].thinkingLevelMap?.off).toBeNull();
		}
	});
});
