import { describe, expect, it } from "vitest";
import type { ModuleToolsSurface, ToolInfo } from "../src/core/modules/types.ts";
import { registerToolSearch } from "../src/modules/tool-search/index.ts";

function capture(): { tool: TypeTool; setActive: string[] } {
	let tool: TypeTool | undefined;
	const setActive: string[] = [];
	const tools = [
		toolFor("read_file", "Read a file from disk"),
		toolFor("mcp", "Reach MCP servers through a subagent"),
		toolFor("mcp__server__read_file", "Read a remote file"),
		toolFor("mcp__server__search", "Search the web"),
	];
	const pi = {
		registerTool(definition: TypeTool) {
			tool = definition;
		},
	} as unknown as ModuleToolsSurface;
	registerToolSearch(pi, {
		getAllTools: () => tools,
		getActiveTools: () => [],
		setActiveTools: (names) => setActive.push(...names),
	});
	if (!tool) throw new Error("tool not registered");
	return { tool, setActive };
}

type TypeTool = Parameters<ModuleToolsSurface["registerTool"]>[0];

function toolFor(name: string, description: string): ToolInfo {
	return {
		name,
		description,
		parameters: { type: "object", properties: {} } as never,
		exposure: "direct",
		sourceInfo: { path: name, source: "test" } as never,
	};
}

describe("tool_search", () => {
	it("activates matching tools for the next request", async () => {
		const { tool, setActive } = capture();
		const result = await tool.execute("search-1", { query: "read file" } as never, undefined, undefined, {} as never);
		expect(setActive).toEqual(["read_file"]);
		expect(result.content.map((block) => ("text" in block ? block.text : "")).join("")).toContain("Activated");
	});

	it("ignores mcp__ tools in the catalog and search results", async () => {
		const { tool } = capture();
		const catalog = await tool.execute("mcp-catalog", { query: "" } as never, undefined, undefined, {} as never);
		const catalogText = catalog.content.map((block) => ("text" in block ? block.text : "")).join("");
		expect(catalogText).not.toContain("mcp__server__read_file");
		expect(catalogText).toContain("<name>mcp</name>");

		const search = await tool.execute(
			"mcp-search",
			{ query: "mcp server read" } as never,
			undefined,
			undefined,
			{} as never,
		);
		expect(search.isError).toBeUndefined();
		expect(JSON.stringify(search.content)).not.toContain("mcp__");
	});

	it("returns a compact catalog when no query is given", async () => {
		const { tool } = capture();
		const result = await tool.execute("search-2", { query: "" } as never, undefined, undefined, {} as never);
		expect(result.isError).toBe(true);
		expect(result.content.map((block) => ("text" in block ? block.text : "")).join("")).toContain(
			"<available_tools>",
		);
	});
});
