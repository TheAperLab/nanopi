/**
 * Harness-level deferred tool discovery.
 *
 * `tool_search` stays declared; it searches a catalog of registered tools and
 * activates matches for the next request. Full schemas leave the prompt until
 * a tool is needed, which is what makes the holding cost of an unused tool low.
 */

import type { ModuleToolsSurface, ToolDefinition, ToolInfo } from "../../core/modules/types.ts";
import { catalogTools, findTools, formatToolCatalog } from "../../core/tool-catalog.ts";

const MAX_CATALOG_CHARS = 27_500;
const MAX_RESULTS = 12;

export interface ToolSearchOptions {
	getAllTools(): ToolInfo[];
	getActiveTools(): string[];
	setActiveTools(names: string[]): void;
}

/** Register the search tool against the session's live tool loadout. */
export function registerToolSearch(pi: ModuleToolsSurface, session: ToolSearchOptions): void {
	const tool: ToolDefinition<typeof Params, { activated?: string[] }> = {
		name: "tool_search",
		label: "Tool search",
		description:
			"Activate a tool by name or task description. The catalog lists callable registered tools whose full schemas are not in the request; activating one makes it callable on the next turn.",
		promptSnippet: "Find and activate a tool that is not currently declared",
		parameters: Params,
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			if (!params.query?.trim()) {
				return {
					content: [
						{
							type: "text" as const,
							text: formatToolCatalog(catalogTools(session.getAllTools()), MAX_CATALOG_CHARS),
						},
					],
					details: {},
					isError: true,
				};
			}
			const matches = findTools(session.getAllTools(), params.query, MAX_RESULTS);
			if (matches.length === 0) {
				return {
					content: [{ type: "text" as const, text: `No tools match "${params.query}".` }],
					details: {},
					isError: true,
				};
			}
			session.setActiveTools([...new Set([...session.getActiveTools(), ...matches.map((tool) => tool.name)])]);
			return {
				content: [
					{
						type: "text" as const,
						text: `Activated for the next request: ${matches.map((tool) => tool.name).join(", ")}.`,
					},
				],
				details: { activated: matches.map((tool) => tool.name) },
			};
		},
	};
	pi.registerTool(tool);
}

const Params = {
	type: "object",
	properties: {
		query: { type: "string", description: "Tool name or short description of what you need" },
	},
	required: ["query"],
	additionalProperties: false,
} as const;

export default function toolSearchExtension(pi: ModuleToolsSurface & ToolSearchOptions): void {
	registerToolSearch(pi, pi);
}
