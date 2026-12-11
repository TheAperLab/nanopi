import { afterEach, describe, expect, test, vi } from "vitest";
import { estimateTextTokens } from "../../ai/src/utils/estimate.ts";

/**
 * Prompt budget of the two SKUs, measured the way a request carries it: the
 * system prompt plus the declaration JSON of every tool the run declares
 * (`name`, `description`, `parameters`). Tokens come from `estimateTextTokens`,
 * the local o200k_base count used by the context meter.
 *
 * Each SKU's components are injected as the defines its buildconfig.json flavor
 * injects, then the module is re-imported so the component reads see them.
 *
 * The ceiling checks the budget. The exact pin makes a change inside the budget
 * visible in review as well.
 */

const CWD = "/home/user/project";
/** Maximum estimated tokens for the prompt and built-in tool declarations. */
const LIMIT = { minimal: 250, base: 1000 } as const;
/** Estimated tokens each SKU spends today, pinned so a change has to be paid for. */
const PINNED = { minimal: 243, base: 997 } as const;

interface Sku {
	defines: Record<string, unknown>;
	/** Names the flavor's tool set lists, or undefined for every built-in tool. */
	toolNames: string[] | undefined;
}

const STANDARD_TOOLS = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];

const SKUS: Record<keyof typeof LIMIT, Sku> = {
	// `minimal`: toolset "bash", no docs and no examples tree.
	minimal: {
		defines: {
			NANOPI_BUILD_TOOLSET: "bash",
			NANOPI_BUILD_TOOLS: ["bash", "powershell"],
			NANOPI_BUILD_COMPONENTS: { docs: false, examples: false },
		},
		toolNames: ["bash", "powershell"],
	},
	// `base`: the standard tool set, no docs and no examples tree.
	base: {
		defines: {
			NANOPI_BUILD_TOOLSET: "standard",
			NANOPI_BUILD_TOOLS: STANDARD_TOOLS,
			NANOPI_BUILD_COMPONENTS: { docs: false, examples: false },
		},
		toolNames: STANDARD_TOOLS,
	},
};

interface ToolDeclaration {
	description: string;
	parameters: unknown;
	promptSnippet?: string;
	promptGuidelines?: string[];
}

interface Measurement {
	prompt: number;
	declarations: number;
	total: number;
	byTool: Record<string, number>;
}

/**
 * Measure one SKU. `declared` narrows the tools the run declares below what the
 * build registers, which is what a session with a `--tools` list sends.
 */
async function measure(sku: Sku, declaredOverride?: string[]): Promise<Measurement> {
	vi.resetModules();
	for (const [name, value] of Object.entries(sku.defines)) vi.stubGlobal(name, value);
	const { buildSystemPrompt } = await import("../src/core/system-prompt.ts");
	const { createAllToolDefinitions } = await import("../src/core/tools/index.ts");

	const definitions = createAllToolDefinitions(CWD) as Record<string, ToolDeclaration>;
	const registered = Object.keys(definitions);
	const declared = (declaredOverride ?? sku.toolNames ?? registered).filter((name) => name in definitions);
	// The prompt's tool list and guidelines come from the active definitions,
	// which `agent-session` collects before it builds the prompt.
	const toolSnippets: Record<string, string> = {};
	const toolGuidelines: Record<string, string[]> = {};
	for (const name of declared) {
		const definition = definitions[name];
		if (definition.promptSnippet) toolSnippets[name] = definition.promptSnippet;
		if (definition.promptGuidelines) toolGuidelines[name] = definition.promptGuidelines;
	}

	const prompt = buildSystemPrompt({ cwd: CWD, selectedTools: declared, toolSnippets, toolGuidelines });
	const declarationTokens = declared.map((name) => ({
		name,
		tokens: estimateTextTokens(
			JSON.stringify({
				name,
				description: definitions[name].description,
				parameters: definitions[name].parameters,
			}),
		),
	}));
	const promptTokens = estimateTextTokens(prompt);
	const declarations = declarationTokens.reduce((sum, entry) => sum + entry.tokens, 0);
	return {
		prompt: promptTokens,
		declarations,
		total: promptTokens + declarations,
		byTool: Object.fromEntries(declarationTokens.map((entry) => [entry.name, entry.tokens])),
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.resetModules();
});

describe("SKU prompt budget", () => {
	test("minimal is pinned to its current cost", async () => {
		const measurement = await measure(SKUS.minimal);
		expect(measurement.total).toBeLessThanOrEqual(LIMIT.minimal);
		expect(measurement.total).toBe(PINNED.minimal);
	});

	test("base is pinned to its current cost", async () => {
		const measurement = await measure(SKUS.base);
		expect(measurement.total).toBeLessThanOrEqual(LIMIT.base);
		expect(measurement.total).toBe(PINNED.base);
	});

	// The narrower loadout keeps its 900-token budget.
	test("base with the four core tools is within 900 tokens", async () => {
		const measurement = await measure(SKUS.base, ["read", "bash", "edit", "write"]);
		expect(measurement.total).toBeLessThanOrEqual(900);
	});

	// A pin that moves has to say what moved. The failure message already carries
	// the total; the per-tool split is what names the declaration behind it.
	test("breaks the declaration cost down per tool", async () => {
		const measurement = await measure(SKUS.minimal);
		expect(measurement.byTool).toEqual({ bash: 75, powershell: 77 });
	});
});
