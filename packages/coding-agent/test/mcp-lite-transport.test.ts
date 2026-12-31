import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpClient } from "../src/modules/mcp-lite/src/client.ts";

describe("MCP Lite responses", () => {
	it("rejects a foreign HTTP response ID", async () => {
		vi.stubGlobal("fetch", async () => Response.json({ id: -1, result: {} }));
		const client = new McpClient("test", { transport: "http", url: "https://mcp.example.test" });
		await expect(client.connect()).rejects.toThrow("ID does not match");
		expect(client.connected).toBe(false);
	});

	it("drains stderr, decodes split UTF-8 and releases completed request listeners", async () => {
		const script = [
			'require("node:readline").createInterface({ input: process.stdin }).on("line", line => {',
			"const { id, method } = JSON.parse(line); if (!id) return;",
			'if (method === "initialize") return process.stderr.write("x".repeat(4 * 1024 * 1024), () => console.log(JSON.stringify({ id, result: {} })));',
			'const bytes = Buffer.from(JSON.stringify({ id, result: { content: [{ type: "text", text: "你好" }] } }) + "\\n");',
			'const cut = bytes.indexOf("你") + 1;',
			"process.stdout.write(bytes.subarray(0, cut));",
			"setTimeout(() => process.stdout.write(bytes.subarray(cut)), 20);",
			"});",
		].join("\n");
		const client = new McpClient("test", { transport: "stdio", command: process.execPath, args: ["-e", script] });
		const { signal } = new AbortController();
		try {
			await client.connect();
			for (let i = 0; i < 3; i++) {
				const reply = await client.callTool("fixture", {}, signal);
				expect(reply.content[0].text).toBe("你好");
				expect(getEventListeners(signal, "abort")).toHaveLength(0);
			}
		} finally {
			await client.close();
		}
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	// Regression for upstream #12224. A notification, a foreign reply and the actual reply share the stream.
	it.each(["\r\n", "\r", "\n"])("assembles a fragmented HTTP event delimited by %j", async (eol) => {
		const cancel = vi.fn();
		const text = "résultat".repeat(2000);
		vi.stubGlobal("fetch", async (_url: string, options: RequestInit) => {
			const { id, method } = JSON.parse(String(options.body)) as { id: number; method: string };
			if (method === "initialize") return Response.json({ id, result: {} });
			if (method === "notifications/initialized") return new Response(null, { status: 202 });
			const bytes = Buffer.from(
				[
					": keepalive",
					"",
					'data: {"jsonrpc":"2.0","method":"notifications/progress"}',
					"",
					`data: {"jsonrpc":"2.0","id":${id},"method":"ping"}`,
					"",
					`data: {"jsonrpc":"2.0","id":"0${id}","result":{}}`,
					"",
					`data: {"jsonrpc":"2.0","id":"${id}",`,
					`data: "result":{"content":[{"type":"text","text":${JSON.stringify(text)}}]}}`,
					"",
					"",
				].join(eol),
			);
			let offset = 0;
			return new Response(
				new ReadableStream<Uint8Array>({
					pull(controller) {
						// Feed the delimiters a byte at a time, including CRLF and a UTF-8 character.
						// Keep the stream open after the reply, as a server may do.
						if (offset < bytes.length) controller.enqueue(bytes.subarray(offset, ++offset));
					},
					cancel,
				}),
				{ headers: { "content-type": "text/event-stream" } },
			);
		});
		const client = new McpClient("test", { transport: "http", url: "https://mcp.example.test" });
		try {
			await client.connect();
			await expect(client.callTool("fixture", {}, undefined)).resolves.toEqual({
				content: [{ type: "text", text }],
				isError: false,
			});
			expect(cancel).toHaveBeenCalledOnce();
		} finally {
			await client.close();
		}
	});

	// Regression for upstream #12205. Some stdio servers echo numeric request IDs as strings.
	it("accepts canonical string IDs over stdio", async () => {
		const script = [
			'const readline = require("node:readline");',
			'readline.createInterface({ input: process.stdin }).on("line", (line) => {',
			"const { id } = JSON.parse(line); if (id === undefined) return;",
			'const reply = (id, name) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { serverInfo: { name } } }));',
			'reply("0" + id, "wrong"); reply(String(id), "fixture");',
			"});",
		].join("\n");
		const client = new McpClient("test", { transport: "stdio", command: process.execPath, args: ["-e", script] });
		try {
			await client.connect();
			expect(client.serverInfo.name).toBe("fixture");
		} finally {
			await client.close();
		}
	});
});
