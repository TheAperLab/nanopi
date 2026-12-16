/**
 * Provider-independent deferred tool discovery.
 *
 * Tool declarations cost prompt tokens on every request. A catalog keeps the
 * names and one-line summaries in the prompt and declares the full schema only
 * for tools the model activates. `tool_search` itself is always declared; its
 * result activates a tool for the next request.
 */

import type { ToolInfo } from "./modules/types.ts";

/** MCP tools are callable only inside subagents, so the main-agent catalog must not offer them. */
const MCP_TOOL_PREFIX = "mcp__";

/** Searchable, activatable subset of registered tools. */
export function catalogTools(tools: readonly ToolInfo[]): ToolInfo[] {
	return tools.filter((tool) => !tool.name.startsWith(MCP_TOOL_PREFIX));
}

/** Escaped for XML so tool summaries cannot break out of the catalog block. */
function escapeXml(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** One-line summary: tool descriptions can be long prose with newlines. */
export function summarizeTool(tool: ToolInfo): string {
	const first = tool.description.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
	return escapeXml(first.trim().slice(0, 160));
}

export function formatToolCatalog(tools: readonly ToolInfo[], maxChars: number): string {
	const lines = ["<available_tools>"];
	let used = lines[0].length;
	for (const tool of tools) {
		const line = `<tool><name>${escapeXml(tool.name)}</name><summary>${summarizeTool(tool)}</summary></tool>`;
		if (used + line.length > maxChars && lines.length > 1) break;
		lines.push(line);
		used += line.length;
	}
	lines.push("</available_tools>");
	return lines.join("\n");
}

/** Case-insensitive score for a short query against a tool name and description. */
export function scoreTool(tool: ToolInfo, query: string): number {
	const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (terms.length === 0) return 0;
	const haystack = `${tool.name} ${tool.description}`.toLowerCase();
	return terms.reduce((score, term) => score + (haystack.includes(term) ? 1 : 0), 0);
}

/** Candidate tools for a search, best matches first and deterministic on ties. */
export function findTools(tools: readonly ToolInfo[], query: string, limit: number): ToolInfo[] {
	return catalogTools(tools)
		.map((tool) => ({ tool, score: scoreTool(tool, query) }))
		.filter((entry) => entry.score > 0)
		.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
		.slice(0, limit)
		.map((entry) => entry.tool);
}
