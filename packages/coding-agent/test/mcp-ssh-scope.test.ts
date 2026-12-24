import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Agent } from "undici";
import { expect, it, vi } from "vitest";
import type { RemoteHost } from "../src/cloud/remote-host/host.ts";
import type { ModuleApi } from "../src/core/modules/types.ts";
import { McpClient } from "../src/modules/mcp-lite/src/client.ts";
import mcpLiteExtension from "../src/modules/mcp-lite/src/index.ts";

it("uses the SSH transport only for MCP entries bound to the connected host and account", async () => {
	// #89
	const directory = await mkdtemp(join(tmpdir(), "nanopi-mcp-ssh-"));
	const hostKey = Buffer.alloc(32).toString("base64").replace(/=$/, "");
	const ssh = { host: "build", hostKey: `SHA256:${hostKey}`, user: "developer" };
	const remoteHost = { host: ssh.host, identity: { ...ssh, peer: "192.0.2.1:22" } } as unknown as RemoteHost;
	const stdio = { transport: "stdio", command: "fixture", env: { TEST_KEY: "dummy" } };
	const seen: Array<{ name: string; remote: boolean }> = [];
	const connect = vi.spyOn(McpClient.prototype, "connect").mockImplementation(async function (this: McpClient) {
		seen.push({ name: this.serverName, remote: this.isRemote });
	});
	const list = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue([]);
	try {
		await writeFile(
			join(directory, "mcp.json"),
			JSON.stringify({
				discovery: { mode: "off" },
				mcpServers: {
					wrongHost: { ...stdio, ssh: { ...ssh, host: "another" } },
					wrongKey: { ...stdio, ssh: { ...ssh, hostKey: `SHA256:${"B".repeat(43)}` } },
					wrongUser: { ...stdio, ssh: { ...ssh, user: "other" } },
					invalidTarget: { ...stdio, ssh: { host: "build" } },
					local: stdio,
					remote: { ...stdio, ssh },
					remoteHttp: { transport: "http", url: "https://example.invalid/mcp", ssh },
				},
			}),
		);
		const api = {
			on(event: string, handler: (event: object, ctx: object) => void) {
				if (event === "session_start") {
					handler(
						{ reason: "startup" },
						{
							cwd: directory,
							remoteHost,
							getAgentDir: () => directory,
							isProjectTrusted: () => false,
						},
					);
				}
			},
			registerCommand() {},
			registerTool() {},
		} as unknown as ModuleApi;
		mcpLiteExtension(api);
		await vi.waitFor(() =>
			expect(seen).toEqual([
				{ name: "local", remote: false },
				{ name: "remote", remote: true },
				{ name: "remoteHttp", remote: true },
			]),
		);
	} finally {
		connect.mockRestore();
		list.mockRestore();
		await rm(directory, { recursive: true, force: true });
	}
});

it("closes the remote stdio transport while it is still initializing", async () => {
	// #89
	const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: "pipe" });
	const exited = once(child, "close");
	const stopProcess = vi.fn(async () => {
		child.kill();
		await exited;
	});
	const startProcess = vi.fn(() => child);
	const remoteHost = { spawn: startProcess, stopProcess } as unknown as RemoteHost;
	const client = new McpClient(
		"fixture",
		{
			transport: "stdio",
			command: "fixture",
			env: { NODE_OPTIONS: "--no-warnings", KEEP: "fixture" },
		},
		remoteHost,
	);
	try {
		const initialized = expect(client.connect()).rejects.toThrow("MCP client closed");
		expect(startProcess).toHaveBeenCalledWith("fixture", [], {
			cwd: undefined,
			env: { KEEP: "fixture" },
			unsetEnv: ["NODE_OPTIONS"],
			stopOnInputClose: true,
		});
		await client.close();
		await initialized;
		expect(stopProcess).toHaveBeenCalledWith(child);
		expect(client.connected).toBe(false);
		expect(await client.listTools()).toEqual([]);
	} finally {
		child.kill();
		await exited;
	}
});

it("closes an HTTP tunnel opened after its MCP client closes", async () => {
	// #89
	const pending = Promise.withResolvers<Awaited<ReturnType<RemoteHost["openHttpTransport"]>>>();
	const remoteHost = { openHttpTransport: () => pending.promise } as unknown as RemoteHost;
	const client = new McpClient("fixture", { transport: "http", url: "https://example.invalid/mcp" }, remoteHost);
	const initialized = expect(client.connect()).rejects.toThrow("MCP client closed");
	await client.close();
	const dispatcher = new Agent();
	const close = vi.fn(() => {
		void dispatcher.destroy();
	});
	pending.resolve({ close, dispatcher });
	await initialized;
	expect(close).toHaveBeenCalledOnce();
	expect(client.connected).toBe(false);
});

it("stops enumerating servers when a session ends during startup", async () => {
	// #89
	const directory = await mkdtemp(join(tmpdir(), "nanopi-mcp-shutdown-"));
	const pending = Promise.withResolvers<void>();
	const connect = vi.spyOn(McpClient.prototype, "connect").mockReturnValue(pending.promise);
	type EventHandler = (event: object, ctx: object) => void | Promise<void>;
	const handlers = new Map<string, EventHandler>();
	try {
		await writeFile(
			join(directory, "mcp.json"),
			JSON.stringify({
				discovery: { mode: "off" },
				mcpServers: {
					first: { transport: "stdio", command: "fixture" },
					second: { transport: "stdio", command: "fixture" },
				},
			}),
		);
		mcpLiteExtension({
			on: (event: string, handler: EventHandler) => handlers.set(event, handler),
			registerTool() {},
			registerCommand() {},
		} as unknown as ModuleApi);
		await handlers.get("session_start")?.(
			{ reason: "startup" },
			{
				cwd: directory,
				getAgentDir: () => directory,
				isProjectTrusted: () => false,
			},
		);
		await handlers.get("session_shutdown")?.({}, {});
		pending.resolve();
		await setImmediate();
		expect(connect).toHaveBeenCalledOnce();
	} finally {
		pending.resolve();
		connect.mockRestore();
		await rm(directory, { recursive: true, force: true });
	}
});
