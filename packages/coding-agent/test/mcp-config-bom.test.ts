import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadMcpConfig } from "../src/modules/mcp-lite/src/config.ts";

describe("mcp-lite config", () => {
	const roots: string[] = [];

	afterEach(() => {
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	function makeProject(mcpJson: string): string {
		const root = mkdtempSync(join(tmpdir(), "nanopi-mcp-config-"));
		roots.push(root);
		const project = join(root, "project");
		mkdirSync(join(project, ".nanopi"), { recursive: true });
		writeFileSync(join(project, ".nanopi", "mcp.json"), mcpJson);
		return project;
	}

	// Ported from earendil-works/pi#11191: Windows PowerShell 5.1 writes a UTF-8 BOM,
	// which made the whole file unparseable and silently dropped every server.
	it("reads a project mcp.json that starts with a UTF-8 BOM", () => {
		const body = JSON.stringify({
			mcpServers: { bomtest: { transport: "stdio", command: "echo", args: ["hi"] } },
			discovery: { mode: "off" },
		});
		const project = makeProject(`\uFEFF${body}`);

		const config = loadMcpConfig(project, {
			agentDir: join(project, "home", ".nanopi", "agent"),
			includeProject: true,
			home: join(project, "home"),
			env: {},
		});

		expect(config.servers.get("bomtest")).toMatchObject({ transport: "stdio", command: "echo" });
		expect(config.discovery.mode).toBe("off");
	});

	it("still reads a project mcp.json without a BOM", () => {
		const body = JSON.stringify({ mcpServers: { plain: { transport: "stdio", command: "cat" } } });
		const project = makeProject(body);

		const config = loadMcpConfig(project, {
			agentDir: join(project, "home", ".nanopi", "agent"),
			includeProject: true,
			home: join(project, "home"),
			env: {},
		});

		expect(config.servers.get("plain")).toMatchObject({ transport: "stdio", command: "cat" });
	});

	it("uses user configuration and discovery when project configuration is excluded", () => {
		const userServer = { transport: "http", url: "https://user.invalid/mcp" };
		const projectServer = { transport: "http", url: "https://project.invalid/mcp" };
		const project = makeProject(JSON.stringify({ mcpServers: { shared: projectServer } }));
		const home = join(project, "home");
		const agentDir = join(home, "agent");
		const globalInclude = join(home, "global-mcp.json");
		const localInclude = join(project, "team-mcp.json");
		const discovered = join(project, ".mcp.json");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(home, ".cursor"), { recursive: true });
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				discovery: { include: [globalInclude, "team-mcp.json"] },
				mcpServers: { shared: userServer },
			}),
		);
		writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { cursor: userServer } }));
		writeFileSync(globalInclude, JSON.stringify({ mcpServers: { globalExtra: userServer } }));
		writeFileSync(localInclude, JSON.stringify({ mcpServers: { localExtra: projectServer } }));
		writeFileSync(discovered, JSON.stringify({ mcpServers: { projectDiscovery: projectServer } }));

		const userConfig = loadMcpConfig(project, { agentDir, home, includeProject: false });
		expect(userConfig.servers.get("shared")).toEqual(userServer);
		expect(userConfig.servers.get("cursor")).toEqual(userServer);
		expect(userConfig.servers.get("globalExtra")).toEqual(userServer);
		expect(userConfig.discoveryFiles).not.toContain(localInclude);
		expect(userConfig.discoveryFiles).not.toContain(discovered);

		const projectConfig = loadMcpConfig(project, { agentDir, home, includeProject: true });
		expect(projectConfig.servers.get("shared")).toEqual(projectServer);
		expect(projectConfig.servers.get("localExtra")).toEqual(projectServer);
		expect(projectConfig.servers.get("projectDiscovery")).toEqual(projectServer);
	});
});
