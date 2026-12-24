import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
