import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import type { RemoteHost } from "../../src/cloud/remote-host/host.ts";
import type { ModuleApi, ModuleToolContext, ToolDefinition } from "../../src/core/modules/types.ts";
import lspMiniExtension from "../../src/modules/pi-lsp-mini/src/index.ts";

export const FAKE_SERVER = join(
	import.meta.dirname,
	"..",
	"..",
	"src",
	"modules",
	"pi-lsp-mini",
	"src",
	"__tests__",
	"fixtures",
	"fake-lsp-server.mjs",
);

export type ToolParams = Record<string, unknown>;

export function mockRemoteHost(
	cwd: string,
	operations: Partial<Pick<RemoteHost, "download" | "upload">> = {},
): RemoteHost {
	return {
		cwd,
		stat,
		download: vi.fn(operations.download ?? ((file) => readFile(file))),
		run: async () => "0\n",
		spawn: vi.fn((command: string, args: string[], options: { cwd: string }) =>
			spawn(command, args, { cwd: options.cwd, stdio: "pipe" }),
		),
		stopProcess: vi.fn(async (child: ChildProcessWithoutNullStreams) => {
			child.kill();
		}),
		upload: operations.upload,
	} as unknown as RemoteHost;
}

/**
 * Registers the extension against a stub `ModuleApi` and returns the tools it
 * registered by name. The registration is a static interface: the tool objects
 * it captures are what a session would execute, so a test asserts behavior
 * instead of copying the handler body.
 */
export function lspTools(remote?: {
	host: RemoteHost;
	onShutdown: (handler: () => Promise<void>) => void;
}): Map<string, ToolDefinition> {
	const tools = new Map<string, ToolDefinition>();
	const stub = {
		on: (event: string, handler: (_event: object, ctx: { remoteHost?: RemoteHost }) => void | Promise<void>) => {
			if (remote && event === "session_start") handler({}, { remoteHost: remote.host });
			if (remote && event === "session_shutdown") {
				remote.onShutdown(async () => {
					await handler({}, { remoteHost: remote.host });
				});
			}
			return () => undefined;
		},
		registerCommand: () => undefined,
		registerTool: (tool: ToolDefinition) => {
			tools.set(tool.name, tool);
		},
	} as unknown as ModuleApi;
	lspMiniExtension(stub);
	return tools;
}

/** The file's content after a tool ran: a dry-run must leave it untouched. */
export function contents(file: string): string {
	return readFileSync(file, "utf8");
}

/** A project whose only language server is the fake one. `env` steers that server. */
export function project(content: string, env: Record<string, string> = {}): { cwd: string; file: string } {
	const cwd = mkdtempSync(join(tmpdir(), "lsp-tool-"));
	const agentDir = mkdtempSync(join(tmpdir(), "lsp-tool-agent-"));
	writeFileSync(join(cwd, ".git"), "");
	const file = join(cwd, "sample.txt");
	writeFileSync(file, content);
	writeFileSync(
		join(agentDir, "lsp.json"),
		JSON.stringify({
			servers: [
				{
					id: "fake",
					command: `${process.execPath} ${FAKE_SERVER}`,
					include: [".txt"],
					rootMarkers: [".git"],
					requestTimeout: 20_000,
				},
			],
		}),
	);
	process.env.NANOPI_CODING_AGENT_DIR = agentDir;
	for (const [key, value] of Object.entries(env)) process.env[key] = value;
	return { cwd, file };
}

/** Runs one tool as a session would and returns the text it answered with. */
export async function run(
	tools: Map<string, ToolDefinition>,
	name: string,
	cwd: string,
	params: ToolParams,
	remoteHost?: RemoteHost,
): Promise<string> {
	const tool = tools.get(name);
	if (!tool) throw new Error(`tool ${name} was not registered; got ${[...tools.keys()].join(", ")}`);
	const result = await tool.execute("test-call", params, undefined, undefined, {
		cwd,
		remoteHost,
		ui: { notify: () => undefined },
	} as unknown as ModuleToolContext);
	const first = result.content[0];
	return first && first.type === "text" ? first.text : "";
}
