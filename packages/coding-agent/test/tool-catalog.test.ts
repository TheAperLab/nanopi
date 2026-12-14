import { describe, expect, it } from "vitest";
import type { ToolInfo } from "../src/core/modules/types.ts";
import { catalogTools, findTools, formatToolCatalog } from "../src/core/tool-catalog.ts";

function tool(name: string, description: string): ToolInfo {
	return {
		name,
		description,
		parameters: { type: "object", properties: {} } as never,
		exposure: "direct",
		sourceInfo: { path: name, source: "test" } as never,
	};
}

describe("tool catalog", () => {
	const tools = [tool("read_file", "Read a file from disk"), tool("git_status", "Show git working tree status")];

	it("formats a compact catalog and respects the character cap", () => {
		const catalog = formatToolCatalog(tools, 200);
		expect(catalog).toContain("<name>read_file</name>");
		expect(catalog.length).toBeLessThanOrEqual(220);
	});

	it("excludes mcp__ tools that the main agent cannot call", () => {
		const withMcp = [...tools, tool("mcp__server__read_file", "Read a remote file")];
		expect(catalogTools(withMcp).map((item) => item.name)).toEqual(["read_file", "git_status"]);
		expect(findTools(withMcp, "read", 5).map((item) => item.name)).toEqual(["read_file"]);
		expect(formatToolCatalog(withMcp, 200)).not.toContain("mcp__server__read_file");
	});

	it("ranks matches by query terms", () => {
		expect(findTools(tools, "git status", 2).map((item) => item.name)).toEqual(["git_status"]);
		expect(findTools(tools, "file", 2).map((item) => item.name)).toEqual(["read_file"]);
		expect(findTools(tools, "unknown", 2)).toEqual([]);
	});
});
