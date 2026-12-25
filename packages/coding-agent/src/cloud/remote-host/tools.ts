import { posix } from "node:path";
import type { FileApproval } from "@nanopi/pi-extra";
import { Minimatch } from "minimatch";
import { fileVersion } from "../../core/tools/file-hash.ts";
import {
	createAllToolDefinitions,
	createEditToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ToolsOptions,
} from "../../core/tools/index.ts";
import { registerFileApprovalConsumer } from "../../core/tools/tool-definition-wrapper.ts";
import { waitForChildProcess } from "../../utils/child-process.ts";
import { detectSupportedImageMimeType } from "../../utils/mime.ts";
import { quoteRemoteArgument, type RemoteHost } from "./host.ts";

const remoteToolNames = ["read", "write", "edit", "bash", "grep", "find", "ls"];

function verifyApproval(path: string, approval: FileApproval, version: string | null): void {
	if (approval.path !== path || approval.version !== version) {
		throw new Error("The approved change was not applied: the remote file changed since approval was requested.");
	}
}

export function createRemoteTools(host: RemoteHost, options: ToolsOptions, names?: readonly string[]) {
	const resolvePath = (path: string) => host.resolve(path);
	const tools = createAllToolDefinitions(
		host.cwd,
		{
			...options,
			bash: { limits: options.bash?.limits, operations: host.bash, exposeSessionEnvironment: false },
			find: {
				...options.find,
				resolvePath,
				operations: {
					exists: async (path, signal) =>
						!!(await host.run(`test ! -d ${quoteRemoteArgument(path)} || printf yes`, { signal })),
					glob: async (pattern, cwd, { limit, signal }) => {
						signal?.throwIfAborted();
						const normalized = pattern.replaceAll("\\", "/").replace(/^\//, "");
						const glob =
							normalized.includes("/") && !normalized.startsWith("**/") ? `**/${normalized}` : normalized;
						const matcher = new Minimatch(glob, { matchBase: true, dot: true });
						const child = host.spawn(
							"rg",
							["--files", "--hidden", "--null", "--no-require-git", "-g", "!.git", "-g", "!node_modules"],
							{ cwd },
						);
						child.stdin.end();
						const matches: string[] = [];
						let pending = "";
						let stderr = "";
						const stop = () => child.kill();
						child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
							if (matches.length > limit) return;
							const paths = (pending + chunk).split("\0");
							pending = paths.pop() ?? "";
							for (const path of paths) {
								if (path && matcher.match(path)) matches.push(path);
								if (matches.length > limit) {
									stop();
									break;
								}
							}
						});
						child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
							stderr = (stderr + chunk).slice(-4096);
						});
						signal?.addEventListener("abort", stop, { once: true });
						const timeout = setTimeout(stop, 30_000).unref();
						try {
							const code = await waitForChildProcess(child);
							signal?.throwIfAborted();
							if (matches.length <= limit && code !== 0 && code !== 1) {
								throw new Error(stderr.trim() || `Remote file search failed (status ${code ?? "unknown"}).`);
							}
							return matches.sort();
						} finally {
							clearTimeout(timeout);
							signal?.removeEventListener("abort", stop);
						}
					},
				},
			},
			grep: {
				...options.grep,
				resolvePath,
				spawnRipgrep: (args, cwd) => host.spawn("rg", args, { cwd }),
				operations: {
					isDirectory: async (path) =>
						(await host.run(
							`test -e ${quoteRemoteArgument(path)} && if test -d ${quoteRemoteArgument(path)}; then printf yes; fi`,
						)) === "yes",
					readFile: async (path) => (await host.download(path)).toString("utf8"),
				},
			},
		},
		remoteToolNames.filter((name) => !names || names.includes(name)),
	);
	if (tools.bash) {
		tools.bash.promptGuidelines = tools.bash.promptGuidelines?.filter((rule) => !rule.includes("NANOPI_*"));
	}

	if (tools.read) {
		const definition = createReadToolDefinition(host.cwd, options.read);
		definition.execute = (id, input, signal, update, ctx) => {
			let download: Promise<Buffer> | undefined;
			const readFile = (path: string) => (download ??= host.download(path, signal));
			return createReadToolDefinition(host.cwd, {
				...options.read,
				resolvePath,
				hashStrategy: "ops",
				operations: {
					access: async (path) => {
						await readFile(path);
					},
					readFile,
					textOnlyThroughReadFile: true,
					detectImageMimeType: async (path) => detectSupportedImageMimeType(await readFile(path)),
				},
			}).execute(id, input, signal, update, ctx);
		};
		tools.read = definition;
	}

	if (tools.edit) {
		const definition = createEditToolDefinition(host.cwd);
		definition.execute = (id, input, signal, update, ctx) => {
			let original: Promise<Buffer> | undefined;
			const readFile = (path: string) => (original ??= host.download(path, signal));
			return createEditToolDefinition(host.cwd, {
				resolvePath,
				workspace: host.workspaceId,
				verifyApproval: async (path, approval) => verifyApproval(path, approval, fileVersion(await readFile(path))),
				operations: {
					access: async (path) => {
						await readFile(path);
					},
					readFile,
					writeFile: async (path, content) => {
						await host.upload(path, content, signal, fileVersion(await readFile(path)));
					},
				},
			}).execute(id, input, signal, update, ctx);
		};
		tools.edit = registerFileApprovalConsumer(definition);
	}

	if (tools.write) {
		const definition = createWriteToolDefinition(host.cwd);
		definition.execute = (id, input, signal, update, ctx) => {
			let version: string | null | undefined;
			return createWriteToolDefinition(host.cwd, {
				resolvePath,
				workspace: host.workspaceId,
				verifyApproval: async (path, approval) => {
					if (approval.path !== path) throw new Error("The approved write targets a different file.");
					version = approval.version;
				},
				operations: {
					mkdir: async () => {}, // Upload prepares the destination and its parent directories.
					writeFile: async (path, content) => {
						const result = await host.upload(path, content, signal, version, { capturePrevious: true });
						return result.previousContent;
					},
				},
			}).execute(id, input, signal, update, ctx);
		};
		tools.write = registerFileApprovalConsumer(definition);
	}

	if (tools.ls) {
		const definition = createLsToolDefinition(host.cwd, options.ls);
		definition.execute = (id, input, signal, update, ctx) => {
			const entries = new Map<string, boolean>();
			return createLsToolDefinition(host.cwd, {
				...options.ls,
				resolvePath,
				operations: {
					exists: async (path) =>
						!!(await host.run(`test ! -e ${quoteRemoteArgument(path)} || printf yes`, { signal })),
					stat: async (path) => {
						const directory =
							entries.get(path) ??
							!!(await host.run(`test ! -d ${quoteRemoteArgument(path)} || printf yes`, { signal }));
						return { isDirectory: () => directory };
					},
					readdir: async (path) => {
						return (await host.listDirectory(path, signal)).map((entry) => {
							entries.set(posix.join(path, entry.name), entry.isDirectory());
							return entry.name;
						});
					},
				},
			}).execute(id, input, signal, update, ctx);
		};
		tools.ls = definition;
	}
	return tools;
}
