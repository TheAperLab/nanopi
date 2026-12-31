import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";
import { McpClient } from "../src/modules/mcp-lite/src/client.ts";
import mcpLiteExtension from "../src/modules/mcp-lite/src/index.ts";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));
vi.mock("../src/modules/mcp-lite/src/config.ts", () => ({
	loadMcpConfig: () => ({
		servers: new Map([["demo", { transport: "stdio", command: "fixture" }]]),
		origins: new Map(),
	}),
}));

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	spawn.mockReset();
});

function fakeChild() {
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		kill: vi.fn(),
		exitCode: null,
		signalCode: null,
	});
	spawn.mockReturnValue(child);
	const requests: Array<{ id: string | number }> = [];
	child.stdin.on("data", (data) => {
		const request = JSON.parse(String(data)) as { id: string | number };
		if (request.id !== undefined) requests.push(request);
	});
	return {
		child,
		reply(data: object) {
			const request = requests.shift();
			if (!request) throw new Error("No request to answer");
			child.stdout.write(`${JSON.stringify({ id: request.id, ...data })}\n`);
		},
	};
}

async function startRpc() {
	vi.useFakeTimers();
	const fixture = fakeChild();
	const client = new RpcClient();
	const started = client.start();
	await vi.advanceTimersByTimeAsync(100);
	await started;
	return { ...fixture, client };
}

it("rejects unsuccessful RPC replies even for commands without data", async () => {
	const { client, reply } = await startRpc();
	const pending = client.setSessionName("");
	reply({ type: "response", success: false, error: "Session name cannot be empty" });
	await expect(pending).rejects.toThrow("Session name cannot be empty");
});

it("delivers settled events past a throwing RPC listener", async () => {
	const { client, child } = await startRpc();
	client.onEvent(() => {
		throw new Error("subscriber");
	});
	const idle = client.waitForIdle();
	child.stdout.write('{"type":"agent_settled"}\n');
	await idle;
});

it("rejects startup if a signal ended the child", async () => {
	vi.useFakeTimers();
	const { child } = fakeChild();
	const started = expect(new RpcClient().start()).rejects.toThrow("signal=SIGTERM");
	child.emit("exit", null, "SIGTERM");
	await vi.advanceTimersByTimeAsync(100);
	await started;
});

it("settles pending RPC calls before escalating a stop", async () => {
	const { client, child } = await startRpc();
	const pending = expect(client.getState()).rejects.toThrow("stopped");
	const stopped = client.stop();
	await pending;
	await vi.advanceTimersByTimeAsync(1000);
	await stopped;
	expect(child.kill).toHaveBeenLastCalledWith("SIGKILL");
	expect(vi.getTimerCount()).toBe(0);
});

it("shares one MCP subprocess and rejects pending calls on a broken pipe", async () => {
	const { child, reply } = fakeChild();
	const client = new McpClient("demo", { transport: "stdio", command: "fixture" });
	const connected = Promise.all([client.connect(), client.connect()]);
	reply({ result: {} });
	await connected;
	await client.connect();
	expect(spawn).toHaveBeenCalledOnce();
	const pending = client.listTools();
	child.stdin.emit("error", new Error("EPIPE"));
	await expect(pending).rejects.toThrow("EPIPE");
	expect(client.connected).toBe(false);
	await client.close();
});

it("aborts an unresponsive MCP HTTP handshake at the request deadline", async () => {
	vi.useFakeTimers();
	vi.stubGlobal(
		"fetch",
		(_url: string, { signal }: { signal: AbortSignal }) =>
			new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
	);
	const client = new McpClient("demo", { transport: "http", url: "https://example.invalid" });
	const failed = expect(client.connect()).rejects.toThrow("timed out");
	await vi.advanceTimersByTimeAsync(120000);
	await failed;
	expect(client.connected).toBe(false);
});

it("rejects cyclic MCP pagination", async () => {
	const { reply } = fakeChild();
	const client = new McpClient("demo", { transport: "stdio", command: "fixture" });
	const started = client.connect();
	reply({ result: {} });
	await started;
	const pending = expect(client.listTools()).rejects.toThrow("cursor");
	for (const nextCursor of ["a", "b", "a"]) {
		reply({ result: { tools: [], nextCursor } });
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	await pending;
	await client.close();
});

it("reports MCP readiness only after discovery and clears it on exit", async () => {
	const { child, reply } = fakeChild();
	const hooks: Record<string, (event: object, ctx: object) => void> = {};
	let list!: () => Promise<{ content: Array<{ text: string }> }>;
	mcpLiteExtension({
		on(name: string, handler: (typeof hooks)[string]) {
			hooks[name] = handler;
		},
		registerCommand() {},
		registerTool(tool: { name: string; execute: (id: string, params: object) => ReturnType<typeof list> }) {
			if (tool.name === "mcp") list = () => tool.execute("", {});
		},
	} as never);
	hooks.session_start({}, { getAgentDir: () => ".", isProjectTrusted: () => false });
	expect((await list()).content[0].text).toContain("demo: connecting");
	reply({ result: {} });
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect((await list()).content[0].text).toContain("demo: connecting");
	reply({ result: { tools: [] } });
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect((await list()).content[0].text).toContain("demo: connected");
	child.emit("exit", 1, null);
	expect((await list()).content[0].text).toContain("demo: failed");
	hooks.session_shutdown({}, {});
});
