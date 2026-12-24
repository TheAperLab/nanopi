import { createInterface } from "node:readline";
import type { AgentTool } from "@nanopi/pi-agent-core";
import { spawn, spawnSync } from "child_process";
import { minimatch } from "minimatch";
import path from "path";
import { type Static, Type } from "typebox";
import { getAgentDir } from "../../config.ts";
import { withoutSessionEnv } from "../../utils/child-process.ts";
import { storeToolResult } from "../../utils/tool-result-store.ts";
import { ensureTool } from "../../utils/tools-manager.ts";
import type { ModuleContext, ToolDefinition } from "../modules/types.ts";
import { relativeToRoot, walkFiles } from "./fallback-walker.ts";
import { pathExists, resolveToCwd } from "./path-utils.ts";
import { findRenderers } from "./renderers/find.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import {
	formatSize,
	resolveTruncationLimits,
	type TruncationLimits,
	type TruncationResult,
	truncateHead,
} from "./truncate.ts";

/** Relativize a find result against the search root and normalize it to posix separators. */
export function relativizeFindResultPath(
	resultPath: string,
	searchPath: string,
	pathModule: path.PlatformPath = path,
): string {
	const hadTrailingSeparator =
		resultPath.endsWith(pathModule.sep) || (pathModule.sep === "\\" && resultPath.endsWith("/"));
	const relativePath = pathModule.isAbsolute(resultPath) ? pathModule.relative(searchPath, resultPath) : resultPath;
	const posixPath = relativePath.split(pathModule.sep).join("/");
	return hadTrailingSeparator && !posixPath.endsWith("/") ? `${posixPath}/` : posixPath;
}

const findSchema = Type.Object({
	pattern: Type.String({
		description: "Glob pattern to match files, e.g. '*.ts', '**/*.json', or 'src/**/*.spec.ts'",
	}),
	path: Type.Optional(Type.String({ description: "Directory to search in (default: current directory)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of results (default: 1000)" })),
});

/** fd gained `--no-require-git` in 9.0; 8.x rejects the flag. */
function supportsNoRequireGit(fdPath: string): boolean {
	const result = spawnSync(fdPath, ["--help"], { encoding: "utf8", env: withoutSessionEnv() });
	return `${result.stdout ?? ""}${result.stderr ?? ""}`.includes("--no-require-git");
}

/** fd 8.x rejects the whole invocation with this text instead of ignoring one unknown option. */
function isUnknownFdOptionError(stderr: string): boolean {
	return stderr.includes("which wasn't expected") || stderr.includes("isn't valid in this context");
}

async function formatFindResult(
	lines: string[],
	searchPath: string,
	effectiveLimit: number,
	limits: TruncationLimits,
	fallback = false,
) {
	if (lines.length === 0) {
		const text = fallback
			? `No files found matching pattern\n\n[${FALLBACK_NOTICE}]`
			: "No files found matching pattern";
		return {
			content: [{ type: "text" as const, text }],
			details: fallback ? { fallback: true } : undefined,
		};
	}
	// Callers fetch one result past the limit, so a length above it is proof the walk was cut
	// rather than a guess from a count that happens to equal the limit.
	const resultLimitReached = lines.length > effectiveLimit;
	const relativized = lines.slice(0, effectiveLimit).map((line) => relativizeFindResultPath(line, searchPath));
	const truncation = truncateHead(relativized.join("\n"), {
		maxLines: Number.MAX_SAFE_INTEGER,
		maxBytes: limits.maxBytes,
	});
	let resultOutput = truncation.content;
	const details: FindToolDetails = {};
	const notices: string[] = [];
	if (resultLimitReached) {
		notices.push(`${effectiveLimit} results limit reached`);
		details.resultLimitReached = effectiveLimit;
	}
	if (truncation.truncated) {
		const stored = await storeToolResult(getAgentDir(), relativized.join("\n"), "find");
		details.toolResultRef = stored.ref;
		notices.push(
			`${formatSize(limits.maxBytes)} limit reached; full list saved to ${stored.path} (ref ${stored.ref}). Use recall_tool_result to read it`,
		);
		details.truncation = truncation;
	}
	if (fallback) {
		notices.push(FALLBACK_NOTICE);
		details.fallback = true;
	}
	if (notices.length > 0) {
		resultOutput += `\n\n[${notices.join(". ")}]`;
	}
	return {
		content: [{ type: "text" as const, text: resultOutput }],
		details: Object.keys(details).length > 0 ? details : undefined,
	};
}

/** The character class fd needs for a path separator on Windows. */
const WINDOWS_PATH_SEP = "[/\\]";

/**
 * The globs to hand fd for one request, or undefined when the pattern has no
 * separator and fd should match file names as usual.
 *
 * fd matches `--full-path` globs against the absolute candidate path, so a path
 * pattern needs a leading `**` segment to match anything. That anchored form
 * keeps a pattern off a same-named directory deeper in the tree, while the
 * relative form is the one that reaches files sitting directly in `src/`.
 * Both are run and their results merged.
 */
function findFdPatterns(pattern: string, windows: boolean): string[] | undefined {
	if (!pattern.includes("/")) return undefined;
	const anchored =
		pattern.startsWith("/") || pattern.startsWith("**/") || pattern === "**" ? pattern : `**/${pattern}`;
	// fd matches full paths using native separators on Windows.
	const normalize = (candidate: string) => (windows ? candidate.replaceAll("/", WINDOWS_PATH_SEP) : candidate);
	const patterns = [normalize(anchored)];
	// Both forms run while the limit allows. The relative form alone would widen
	// `src/**/*.ts` to `pkg/src/**`, which is why the anchored form goes first.
	if (anchored.startsWith("**/")) patterns.push(normalize(pattern));
	return patterns;
}

export const findToolSystemPromptContribution = {
	snippet: "Find files by name",
	guidelines: [],
} as const;

export type FindToolInput = Static<typeof findSchema>;

const DEFAULT_LIMIT = 1000;
/** Appended when fd is missing and the in-process walker ran instead. */
const FALLBACK_NOTICE =
	"fd was not found, so this search used a slower in-process walker with the same ignore rules. Call find normally; install fd to make searches faster";

/**
 * The glob contract shared by fd and the in-process walker. A pattern without a
 * slash is matched against the file name, which is what fd --glob does by
 * default; one with a slash is matched against the path relative to the search
 * root, which fd builds from the absolute candidate path for --full-path and
 * the walker builds from the visited file. A root-level 'src/*.ts' therefore
 * gets a leading globstar, so it still matches the search root's own 'src/'.
 *
 * A `**` segment matches zero or more path segments in both, so `src`, then
 * `**`, then `*.ts` also covers the files directly in `src/`. Spelled out here
 * because the joined pattern would close this comment block.
 */
function compileFindGlob(pattern: string): (relativePath: string, name: string) => boolean {
	const normalized = pattern.replaceAll("\\", "/");
	if (!normalized.includes("/")) {
		return (_relativePath, name) => minimatch(name, normalized, { dot: true });
	}
	const rooted = normalized.startsWith("/") ? normalized.slice(1) : normalized;
	// fd matches --full-path patterns against the absolute candidate path, so a root-level path needs the
	// leading globstar to reach the search root's own directory, exactly as --full-path does.
	const anchored = rooted.startsWith("**/") || rooted === "**" ? rooted : `**/${rooted}`;
	return (relativePath) => minimatch(relativePath, anchored, { dot: true });
}

/** Walks `searchPath` for patterns fd would have matched, fetching one result past the limit. */
async function walkForFdFallback(
	pattern: string,
	searchPath: string,
	effectiveLimit: number,
	signal?: AbortSignal,
): Promise<string[]> {
	const matcher = compileFindGlob(pattern);
	const matches: string[] = [];
	await walkFiles(searchPath, {
		signal,
		visit: (filePath) => {
			if (!matcher(relativeToRoot(searchPath, filePath), path.basename(filePath))) return true;
			matches.push(filePath);
			return matches.length <= effectiveLimit;
		},
	});
	return matches;
}

export interface FindToolDetails {
	truncation?: TruncationResult;
	resultLimitReached?: number;
	/** True when fd was missing, so the in-process walker ran instead. */
	fallback?: boolean;
	toolResultRef?: string;
}

/**
 * Pluggable operations for the find tool.
 * Override these to delegate file search to remote systems (for example SSH).
 */
export interface FindOperations {
	/** Check if path exists */
	exists: (absolutePath: string, signal?: AbortSignal) => Promise<boolean> | boolean;
	/** Find files matching glob pattern. Returns relative or absolute paths. */
	glob: (
		pattern: string,
		cwd: string,
		options: { ignore: string[]; limit: number; signal?: AbortSignal },
	) => Promise<string[]> | string[];
}

const defaultFindOperations: FindOperations = {
	exists: pathExists,
	// This is a placeholder. Actual fd execution happens in execute() when no custom glob is provided.
	glob: () => [],
};

export interface FindToolOptions {
	resolvePath?: (path: string) => string;
	/** Custom operations for find. Default: local filesystem plus fd */
	operations?: FindOperations;
	/** Limits the result is cut to. Defaults to the built-in tool output limits. */
	limits?: Partial<TruncationLimits>;
}

export function createFindToolDefinition(
	cwd: string,
	options?: FindToolOptions,
): ToolDefinition<typeof findSchema, FindToolDetails | undefined> {
	const customOps = options?.operations;
	const limits = resolveTruncationLimits(options?.limits);
	return {
		name: "find",
		label: "find",
		description: `Find files by glob pattern; respects .gitignore. Truncated to ${DEFAULT_LIMIT} results or ${limits.maxBytes / 1024}KB.`,
		promptSnippet: findToolSystemPromptContribution.snippet,
		parameters: findSchema,
		async execute(
			_toolCallId,
			{ pattern, path: searchDir, limit }: { pattern: string; path?: string; limit?: number },
			signal?: AbortSignal,
			_onUpdate?,
			ctx?: ModuleContext,
		) {
			return new Promise((resolve, reject) => {
				if (signal?.aborted) {
					reject(new Error("Operation aborted"));
					return;
				}

				let settled = false;
				let stopChild: (() => void) | undefined;
				const settle = (fn: () => void) => {
					if (settled) return;
					settled = true;
					signal?.removeEventListener("abort", onAbort);
					stopChild = undefined;
					fn();
				};
				const onAbort = () => {
					stopChild?.();
					settle(() => reject(new Error("Operation aborted")));
				};
				signal?.addEventListener("abort", onAbort, { once: true });

				(async () => {
					try {
						const searchPath =
							options?.resolvePath?.(searchDir || ".") ?? resolveToCwd(searchDir || ".", ctx?.cwd || cwd);
						// A limit below 1 would return nothing at all, so it means 1.
						const effectiveLimit = limit === undefined ? DEFAULT_LIMIT : Math.max(1, Math.floor(limit));
						const ops = customOps ?? defaultFindOperations;

						// If custom operations provide glob(), use that instead of fd.
						if (customOps?.glob) {
							if (!(await ops.exists(searchPath, signal))) {
								settle(() => reject(new Error(`Path not found: ${searchPath}`)));
								return;
							}
							if (signal?.aborted) {
								settle(() => reject(new Error("Operation aborted")));
								return;
							}
							const results = await ops.glob(pattern, searchPath, {
								ignore: ["**/node_modules/**", "**/.git/**"],
								limit: effectiveLimit,
								signal,
							});
							if (signal?.aborted) {
								settle(() => reject(new Error("Operation aborted")));
								return;
							}
							if (results.length === 0) {
								settle(() =>
									resolve({
										content: [{ type: "text", text: "No files found matching pattern" }],
										details: undefined,
									}),
								);
								return;
							}

							settle(
								() => void formatFindResult(results, searchPath, effectiveLimit, limits).then(resolve, reject),
							);
							return;
						}

						// Default implementation uses fd, and walks in process when it is missing.
						const fdPath = await ensureTool("fd");
						if (signal?.aborted) {
							settle(() => reject(new Error("Operation aborted")));
							return;
						}
						if (!fdPath) {
							const matches = await walkForFdFallback(pattern, searchPath, effectiveLimit, signal);
							if (signal?.aborted) {
								settle(() => reject(new Error("Operation aborted")));
								return;
							}
							settle(
								() =>
									void formatFindResult(matches, searchPath, effectiveLimit, limits, true).then(
										resolve,
										reject,
									),
							);
							return;
						}

						const baseArgs: string[] = ["--glob", "--color=never", "--hidden"];

						// fd normally ignores .gitignore outside git repos, so keep --no-require-git
						// there. Inside repos, use fd's default git-aware behavior so parent
						// .gitignore rules stop at nested repo boundaries:
						// https://github.com/NekoSekaiMoe/nanopi/issues/5960
						let insideGitRepo = false;
						for (let current = searchPath; ; ) {
							if (await pathExists(path.join(current, ".git"))) {
								insideGitRepo = true;
								break;
							}
							const parent = path.dirname(current);
							if (parent === current) break;
							current = parent;
						}
						const noRequireGit = !insideGitRepo && supportsNoRequireGit(fdPath);
						baseArgs.push("--max-results", String(effectiveLimit + 1));

						const patterns = findFdPatterns(pattern, process.platform === "win32");
						if (patterns) baseArgs.push("--full-path");

						const runFd = (args: string[]): Promise<{ code: number | null; stderr: string; lines: string[] }> =>
							new Promise((resolveFd, rejectFd) => {
								const child = spawn(fdPath, args, {
									// fd is a child process: no editor channel URL, no parent session metadata.
									env: withoutSessionEnv(),
									stdio: ["ignore", "pipe", "pipe"],
								});
								const rl = createInterface({ input: child.stdout });
								let stderr = "";
								const lines: string[] = [];
								stopChild = () => {
									if (!child.killed) {
										child.kill();
									}
								};
								child.stderr?.on("data", (chunk) => {
									stderr += chunk.toString();
								});
								rl.on("line", (line) => {
									lines.push(line);
								});
								child.on("error", (error) => {
									rl.close();
									rejectFd(new Error(`Failed to run fd: ${error.message}`));
								});
								child.on("close", (code) => {
									rl.close();
									resolveFd({ code, stderr, lines });
								});
							});

						const withNoRequireGit = (args: string[]) =>
							noRequireGit ? [args[0], "--no-require-git", ...args.slice(1)] : args;
						const paths: string[] = [];
						const seen = new Set<string>();
						// One run per pattern; fd matches a single glob per invocation.
						for (const fdPattern of patterns ?? [pattern]) {
							const callArgs = [...baseArgs, "--", fdPattern, searchPath];
							let result = await runFd(withNoRequireGit(callArgs));
							if (signal?.aborted) {
								settle(() => reject(new Error("Operation aborted")));
								return;
							}
							// `--no-require-git` exists from fd 9.0. A binary that still rejects it falls back
							// to fd's default behaviour, which only honours .gitignore inside a git repo:
							// hierarchical rules still work there, so retrying is better than failing.
							if (noRequireGit && result.code !== 0 && isUnknownFdOptionError(result.stderr)) {
								result = await runFd(callArgs);
								if (signal?.aborted) {
									settle(() => reject(new Error("Operation aborted")));
									return;
								}
							}
							const { code, stderr, lines } = result;
							const output = lines.join("\n");
							if (code !== 0 && !output) {
								settle(() => reject(new Error(stderr.trim() || `fd exited with code ${code}`)));
								return;
							}
							for (const rawLine of lines) {
								const line = rawLine.replace(/\r$/, "").trim();
								if (!line || seen.has(line)) continue;
								seen.add(line);
								paths.push(line);
							}
							// Stop one past the limit: `formatFindResult` cuts the tail and reports
							// the limit only when there really was a file past it.
							if (paths.length > effectiveLimit) break;
						}
						paths.sort();
						settle(() => void formatFindResult(paths, searchPath, effectiveLimit, limits).then(resolve, reject));
					} catch (e) {
						if (signal?.aborted) {
							settle(() => reject(new Error("Operation aborted")));
							return;
						}
						const error = e instanceof Error ? e : new Error(String(e));
						settle(() => reject(error));
					}
				})();
			});
		},
		...findRenderers,
	};
}

export function createFindTool(cwd: string, options?: FindToolOptions): AgentTool<typeof findSchema> {
	return wrapToolDefinition(createFindToolDefinition(cwd, options));
}
