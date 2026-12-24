/**
 * mcp-lite config: `~/.nanopi/mcp.json` (global) plus `.nanopi/mcp.json`
 * (project, per-server override), mirroring the pi-mcp-extension layout:
 *
 * { "mcpServers": { "name": { "transport": "stdio", "command": "npx", "args": [...] } } }
 *
 * Both files also accept `discovery` (see `resolveDiscovery`) to control the
 * automatic import of MCP servers configured for other clients.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { McpServerConfig } from "./client.ts";
import { discoverServers, type DiscoveryOptions, hasProjectDiscoveryFiles } from "./discover.ts";


export type McpDiscoveryMode = "auto" | "off";

/** `discovery` block, accepted in the global or the project `mcp.json`. */
export interface McpDiscoverySettings {
	mode?: McpDiscoveryMode;
	/** Restrict discovery to user-level files: a project file can start arbitrary commands. */
	globalOnly?: boolean;
	/** Extra config files to read, relative to the project or absolute. */
	include?: string[];
	/** Config files to skip, relative to the project or absolute. */
	exclude?: string[];
}

export interface McpConfig {
	servers: Map<string, McpServerConfig>;
	sources: string[];
	/** Files the servers came from, in merge order (`mcp.json` first). */
	origins: Map<string, string>;
	/** Per-file read errors and skipped entries, surfaced by `/mcp`. */
	problems: string[];
	discovery: McpDiscoverySettings;
	/** Where the file was found, for the status line. */
	discoveryFiles: string[];
}

function parseTransport(value: unknown): McpServerConfig | undefined {
	if (!value || typeof value !== "object") return undefined;
	const record = value as Record<string, unknown>;
	const transport = record.transport;
	if (transport === "stdio" && typeof record.command === "string") {
		return {
			transport: "stdio",
			command: record.command,
			...(Array.isArray(record.args) && record.args.every((a) => typeof a === "string")
				? { args: record.args as string[] }
				: {}),
			...(record.env && typeof record.env === "object" ? { env: record.env as Record<string, string> } : {}),
			...(typeof record.cwd === "string" ? { cwd: record.cwd } : {}),
		};
	}
	if ((transport === "http" || transport === "sse" || transport === "streamable-http") && typeof record.url === "string") {
		return {
			transport: transport === "streamable-http" ? "http" : (transport as "http" | "sse"),
			url: record.url,
			...(record.headers && typeof record.headers === "object"
				? { headers: record.headers as Record<string, string> }
				: {}),
		};
	}
	return undefined;
}

type ConfiguredServer = McpServerConfig | { problem: string };

export function parseServerEntry(name: string, value: unknown): ConfiguredServer | undefined {
	if (!value || typeof value !== "object") return undefined;
	const record = value as Record<string, unknown>;
	if (record.transport !== "ssh" && !Object.hasOwn(record, "ssh")) return parseTransport(record);
	if (record.transport !== "ssh" || Object.hasOwn(record, "command") || Object.hasOwn(record, "url")) {
		return { problem: `server "${name}" must use transport "ssh" and put its launch settings under "server"` };
	}
	const target = record.ssh && typeof record.ssh === "object" ? record.ssh as Record<string, unknown> : {};
	const { host, hostKey, user } = target;
	if (
		typeof host !== "string" || !host ||
		typeof hostKey !== "string" || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(hostKey) ||
		typeof user !== "string" || !user
	) return { problem: `server "${name}" needs a valid SSH host, host key fingerprint, and user` };
	const server = parseTransport(record.server);
	if (!server) return { problem: `server "${name}" needs a valid stdio or HTTP configuration under "server"` };
	return { ...server, ssh: { host, hostKey, user } };
}

/** Parse a config file, tolerating the UTF-8 BOM that Windows PowerShell writes. */
export function readJsonConfig(file: string): unknown {
	const text = readFileSync(file, "utf8");
	return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

function readConfigFile(file: string): Map<string, ConfiguredServer> {
	const servers = new Map<string, ConfiguredServer>();
	if (!existsSync(file)) return servers;
	try {
		const parsed: unknown = readJsonConfig(file);
		const mcpServers =
			parsed && typeof parsed === "object" ? (parsed as { mcpServers?: unknown }).mcpServers : undefined;
		if (!mcpServers || typeof mcpServers !== "object") return servers;
		for (const [name, value] of Object.entries(mcpServers as Record<string, unknown>)) {
			const config = parseServerEntry(name, value);
			if (config) servers.set(name, config);
		}
	} catch {
		// Malformed config files are skipped; /mcp reports the servers that did load.
	}
	return servers;
}

function readDiscoverySettings(file: string): McpDiscoverySettings {
	if (!existsSync(file)) return {};
	try {
		const parsed: unknown = readJsonConfig(file);
		const block =
			parsed && typeof parsed === "object" ? (parsed as { discovery?: unknown }).discovery : undefined;
		if (!block || typeof block !== "object") return {};
		const record = block as Record<string, unknown>;
		const settings: McpDiscoverySettings = {};
		if (record.mode === "auto" || record.mode === "off") settings.mode = record.mode;
		if (typeof record.globalOnly === "boolean") settings.globalOnly = record.globalOnly;
		const strings = (value: unknown): string[] | undefined =>
			Array.isArray(value) && value.every((entry) => typeof entry === "string") ? (value as string[]) : undefined;
		const include = strings(record.include);
		if (include) settings.include = include;
		const exclude = strings(record.exclude);
		if (exclude) settings.exclude = exclude;
		return settings;
	} catch {
		return {};
	}
}

/** Nothing to import from, and no API to keep stable: auto-discovery is session-wide on unless disabled. */
export function resolveDiscovery(
	globalSettings: McpDiscoverySettings,
	projectSettings: McpDiscoverySettings,
): McpDiscoverySettings {
	return {
		...globalSettings,
		...projectSettings,
		mode: projectSettings.mode ?? globalSettings.mode ?? "auto",
		include: [...(globalSettings.include ?? []), ...(projectSettings.include ?? [])],
		exclude: [...(globalSettings.exclude ?? []), ...(projectSettings.exclude ?? [])],
	};
}

function discoveryOptions(
	cwd: string,
	discovery: McpDiscoverySettings,
	options: { includeProject: boolean; env?: DiscoveryOptions["env"]; home?: string },
): DiscoveryOptions {
	return {
		cwd,
		home: options.home ?? homedir(),
		env: options.env,
		globalOnly: !options.includeProject || discovery.globalOnly === true,
		// A relative include selects a file from the current workspace.
		include: options.includeProject ? discovery.include : discovery.include?.filter((entry) => isAbsolute(entry)),
		exclude: discovery.exclude,
		enabled: discovery.mode !== "off",
	};
}

/** Probe for project sources without reading project configuration before trust. */
export function hasProjectMcpFiles(cwd: string, agentDir: string, home: string): boolean {
	if (existsSync(join(cwd, ".nanopi", "mcp.json"))) return true;
	const discovery = readDiscoverySettings(join(agentDir, "mcp.json"));
	return hasProjectDiscoveryFiles(discoveryOptions(cwd, discovery, { home, includeProject: true }));
}

/**
 * Global config, then project overrides per server name, then the servers
 * discovered in other clients' config files.
 *
 * Discovered entries sit *below* the user's own files: an explicit
 * `~/.nanopi/mcp.json` or `.nanopi/mcp.json` entry with the same name wins,
 * which keeps the manual file authoritative while a machine that only ever
 * configured MCP for Cursor or Claude still gets working tools.
 */
/**
 * `agentDir` is the host's directory (`ctx.getAgentDir()`). Deriving it here
 * from `homedir()` ignored the `NANOPI_CODING_AGENT_DIR` override and the
 * tilde expansion the host does, so a user who moved their config was read
 * from two different places depending on which module asked.
 */
export function loadMcpConfig(
	cwd: string,
	options: { agentDir: string; includeProject: boolean; env?: Record<string, string | undefined>; home?: string },
): McpConfig {
	const globalFile = join(options.agentDir, "mcp.json");
	const projectFile = join(cwd, ".nanopi", "mcp.json");
	const servers = new Map<string, McpServerConfig>();
	const origins = new Map<string, string>();
	const sources: string[] = [];
	const problems: string[] = [];

	const globalServers = readConfigFile(globalFile);
	const projectServers = options.includeProject ? readConfigFile(projectFile) : new Map<string, ConfiguredServer>();
	// Global first, then project: a project entry overrides a global one by name.
	const explicit = new Map([...globalServers, ...projectServers]);
	for (const [name, config] of explicit) {
		const source = projectServers.has(name) ? projectFile : globalFile;
		if ("problem" in config) {
			problems.push(`${source}: ${config.problem}`);
			continue;
		}
		servers.set(name, config);
		origins.set(name, source);
	}
	if (globalServers.size > 0) sources.push(globalFile);
	if (projectServers.size > 0) sources.push(projectFile);

	const discovery = resolveDiscovery(
		readDiscoverySettings(globalFile),
		options.includeProject ? readDiscoverySettings(projectFile) : {},
	);
	const found = discoverServers(discoveryOptions(cwd, discovery, options));
	for (const server of found.servers) {
		if (explicit.has(server.name)) continue; // an invalid SSH entry also claims its name
		servers.set(server.name, server.config);
		origins.set(server.name, server.source);
	}
	return { servers, sources, origins, problems: [...problems, ...found.problems], discovery, discoveryFiles: found.sources };
}
