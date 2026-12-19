/** Regression for issue #852: web actions live behind one tool name. */
import { describe, expect, test } from "vitest";
import websearch from "../src/modules/websearch/src/index.ts";

type Tool = {
	name: string;
	execute: (...args: any[]) => Promise<any>;
};

function surface(): { tools: Map<string, Tool>; pi: any } {
	const tools = new Map<string, Tool>();
	const pi = {
		registerTool: (tool: Tool) => tools.set(tool.name, tool),
		registerCommand: () => {},
	};
	return { tools, pi };
}

function ctx(cwd = process.cwd()): any {
	return { cwd, getAgentDir: () => cwd, tools: [] };
}

describe("tool merge (issue #852)", () => {
	test("registers one web tool", () => {
		const first = surface();
		websearch(first.pi as never);
		expect([...first.tools.keys()]).toEqual(["web"]);
	});

	test("web action=search validates the query before touching the engine chain", async () => {
		const { tools, pi } = surface();
		websearch(pi as never);
		const web = tools.get("web")!;
		const result = await web.execute("call-search", { action: "search" }, undefined, undefined, ctx());
		expect(result.content[0].text).toContain("needs a non-empty query");
		expect(result.details.action).toBe("search");
	});

	test("web action=fetch reports an invalid URL before touching the engine chain", async () => {
		const { tools, pi } = surface();
		websearch(pi as never);
		const web = tools.get("web")!;
		const result = await web.execute(
			"call-fetch",
			{ action: "fetch", url: "not-a-url" },
			undefined,
			undefined,
			ctx(),
		);
		expect(result.content[0].text).toContain("http(s)");
		expect(result.details.action).toBe("fetch");
	});
});
