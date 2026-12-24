import type { AgentTool } from "@nanopi/pi-agent-core";
import type { ImageContent, ModelImageResizeOptions, TextContent } from "@nanopi/pi-ai";
import { createHash } from "crypto";
import { constants, type Stats } from "fs";
import { access as fsAccess, readFile as fsReadFile, stat as fsStat } from "fs/promises";
import { type Static, Type } from "typebox";
import { getAgentDir } from "../../config.ts";
import { processImage } from "../../utils/image-process.ts";
import { detectSupportedImageMimeTypeFromFile } from "../../utils/mime.ts";
import { storeToolResult } from "../../utils/tool-result-store.ts";
import type { ModuleContext, ToolDefinition } from "../modules/types.ts";
import { hashFileSha256 } from "./file-hash.ts";
import { pageText as pageBackendText, readLinePage } from "./line-reader.ts";
import { resolveReadPathAsync } from "./path-utils.ts";
import { getReadView, recordRead, recordReadView } from "./read-snapshot.ts";
import { readRenderers } from "./renderers/read.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import {
	formatSize,
	resolveTruncationLimits,
	type TruncationLimits,
	type TruncationResult,
	truncateHead,
} from "./truncate.ts";

const readSchema = Type.Object({
	path: Type.String({ description: "Path to the file to read (relative or absolute)" }),
	offset: Type.Optional(Type.Number({ description: "Line number to start reading from (1-indexed)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of lines to read" })),
	full: Type.Optional(
		Type.Boolean({ description: "Force the full text even if this file was already read unchanged." }),
	),
});

export const readToolSystemPromptContribution = {
	snippet: "Read file contents",
	guidelines: [],
} as const;

export type ReadToolInput = Static<typeof readSchema>;

/**
 * Structured result for programmatic callers: the text for text files, and an image block for
 * images. `note` is the text that goes with the image, such as resize hints. Property descriptions
 * are left out so the type stays on one line in tool descriptions.
 */
const readOutputSchema = Type.Union([
	Type.String(),
	Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String(), note: Type.String() }),
]);

export type ReadToolOutput = Static<typeof readOutputSchema>;

export interface ReadToolDetails {
	truncation?: TruncationResult;
	toolResultRef?: string;
	/** Id of the text-only model that read an image. Shown to the user, never sent to the model. */
	imageUnsupportedByModel?: string;
}

/**
 * Pluggable operations for the read tool.
 * Override these to delegate file reading to remote systems (for example SSH).
 */
export interface ReadOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/** Check if file is readable (throw if not) */
	access: (absolutePath: string) => Promise<void>;
	/** Detect image MIME type, return null or undefined for non-images */
	detectImageMimeType?: (absolutePath: string) => Promise<string | null | undefined>;
	/** Stat the file so `edit` can tell later whether it changed. Omitted means "no snapshot". */
	stat?: (absolutePath: string) => Promise<{ size: number; mtimeMs: number }>;
	/**
	 * Refuse anything that is not a regular file, before it is opened. Defaults to the local
	 * `stat` check. A backend whose files exist only on the far side has no local type to test,
	 * so it omits this and owns the check itself.
	 */
	assertRegularFile?: (absolutePath: string) => Promise<void>;
	/**
	 * Set when the backend's paths are not paths of this filesystem, so `readFile` is the only
	 * way to reach the content. Text is then paged in memory instead of streamed by path.
	 * Defaults to false: a local backend keeps the streaming reader, which holds one page of a
	 * huge log instead of the whole file.
	 */
	textOnlyThroughReadFile?: boolean;
}

/** Where the unchanged-read content fingerprint comes from. */
export type ReadHashStrategy = "ops" | "stream";

const defaultReadOperations: ReadOperations = {
	readFile: (path) => fsReadFile(path),
	access: (path) => fsAccess(path, constants.R_OK),
	detectImageMimeType: detectSupportedImageMimeTypeFromFile,
	stat: (path) => fsStat(path),
	assertRegularFile: async (path) => assertRegularFile(path, await fsStat(path)),
};

export interface ReadToolOptions {
	/** Resolve a workspace path belonging to a custom filesystem. */
	resolvePath?: (path: string) => string;
	/** Whether to auto-resize images. Default: true */
	autoResizeImages?: boolean;
	/** Fallback resize profile when the execution context has no model metadata. */
	resizeOptions?: ModelImageResizeOptions;
	/** Custom operations for file reading. Default: local filesystem */
	operations?: ReadOperations;
	/**
	 * How the unchanged-read guard fingerprints a full file. Default: "stream" for
	 * custom operations, "ops" for the local filesystem. Remote operations cannot
	 * be streamed by path, and a guard that cannot hash simply does not suppress.
	 */
	hashStrategy?: ReadHashStrategy;
	/** Limits the result is cut to. Defaults to the built-in tool output limits. */
	limits?: Partial<TruncationLimits>;
}

/** The image block and its note, or the text for text files and images that could not be processed. */
function toReadOutput(content: (TextContent | ImageContent)[]): ReadToolOutput {
	const text = content.find((block) => block.type === "text")?.text ?? "";
	const image = content.find((block) => block.type === "image");
	return image ? { type: "image", data: image.data, mimeType: image.mimeType, note: text } : text;
}

/** Content fingerprint for the unchanged-read guard; only full reads allocate it. */
function contentHash(buffer: Buffer): string {
	return createHash("sha256").update(buffer).digest("hex");
}

/** What the path is, for the guard's error message. */
function describeKind(stats: Stats): string {
	if (stats.isDirectory()) return "a directory";
	if (stats.isFIFO()) return "a named pipe (FIFO)";
	if (stats.isSocket()) return "a socket";
	if (stats.isCharacterDevice()) return "a character device";
	if (stats.isBlockDevice()) return "a block device";
	return "not a regular file";
}

/**
 * Refuses anything that is not a regular file.
 *
 * Opening a FIFO or a character device blocks until a writer shows up: `read` on
 * a shell-created FIFO, on `/dev/tty`, or on a stale socket never returns, and
 * the agent loop hangs with no way out. The type check is the only thing that
 * stops the open from happening at all, so it runs before any read.
 */
function assertRegularFile(absolutePath: string, stats: Stats): void {
	if (stats.isFile()) return;
	throw new Error(`${absolutePath} is ${describeKind(stats)}, not a regular file. Use bash if you need its content.`);
}

export function createReadToolDefinition(
	cwd: string,
	options?: ReadToolOptions,
): ToolDefinition<typeof readSchema, ReadToolDetails | undefined> {
	const autoResizeImages = options?.autoResizeImages ?? true;
	const fallbackResizeOptions = options?.resizeOptions;
	const customOperations = options?.operations !== undefined;
	const ops = options?.operations ?? defaultReadOperations;
	const hashStrategy = options?.hashStrategy ?? (customOperations ? "stream" : "ops");
	const limits = resolveTruncationLimits(options?.limits);
	// A backend that serves files the local filesystem cannot see has neither a local stat nor a
	// local stream: every local read would fail with ENOENT on a file the backend just listed.
	const statFile = ops.stat;
	const hashFullFile = async (absolutePath: string): Promise<string | undefined> => {
		if (hashStrategy === "ops") return contentHash(await ops.readFile(absolutePath));
		try {
			return await hashFileSha256(absolutePath);
		} catch {
			return undefined;
		}
	};
	return {
		name: "read",
		label: "read",
		description: `Read a file. Text is truncated to ${limits.maxLines} lines or ${limits.maxBytes / 1024}KB; page large files with offset/limit. Images (jpg, png, gif, webp, bmp) are sent as attachments.`,
		promptSnippet: readToolSystemPromptContribution.snippet,
		promptGuidelines: [...readToolSystemPromptContribution.guidelines],
		parameters: readSchema,
		outputSchema: readOutputSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(
			_toolCallId,
			{ path, offset, limit, full }: { path: string; offset?: number; limit?: number; full?: boolean },
			signal?: AbortSignal,
			_onUpdate?,
			ctx?: ModuleContext,
		) {
			return new Promise<{ content: (TextContent | ImageContent)[]; details: ReadToolDetails | undefined }>(
				(resolve, reject) => {
					if (signal?.aborted) {
						reject(new Error("Operation aborted"));
						return;
					}
					let aborted = false;
					const onAbort = () => {
						aborted = true;
						reject(new Error("Operation aborted"));
					};
					signal?.addEventListener("abort", onAbort, { once: true });

					(async () => {
						try {
							const absolutePath = options?.resolvePath
								? options.resolvePath(path)
								: await resolveReadPathAsync(path, ctx?.cwd || cwd);
							if (aborted) return;
							// Check if file exists and is readable.
							await ops.access(absolutePath);
							if (aborted) return;
							// The backend checks its own file type: a FIFO only the local shell can
							// create still has to be refused, a regular file only the backend holds
							// must not be refused here.
							await ops.assertRegularFile?.(absolutePath);
							const stats = await statFile?.(absolutePath);
							const sessionId = ctx?.sessionManager?.getSessionId();
							const generation =
								ctx?.sessionManager?.getBranch().findLast((entry) => entry.type === "compaction")?.id ?? "";
							const view = sessionId ? getReadView(sessionId, absolutePath) : undefined;
							const isFullFileRead = offset === undefined && limit === undefined;
							// mtime and size alone miss a same-size edit with the timestamp restored.
							// Hash the bytes instead. This only runs for a candidate full re-read, which
							// is already bounded by the read limit, so no extra text reaches the context.
							let unchanged = false;
							if (view && !full && isFullFileRead && sessionId && view.generation === generation) {
								const hash = await hashFullFile(absolutePath);
								unchanged = hash !== undefined && hash === view.contentHash;
							}
							if (unchanged) {
								signal?.removeEventListener("abort", onAbort);
								resolve({
									content: [
										{
											type: "text",
											text: `[Unchanged: ${path} was already read in this context and has not changed. Pass full=true to see the text again.]`,
										},
									],
									details: undefined,
								});
								return;
							}
							const mimeType = ops.detectImageMimeType ? await ops.detectImageMimeType(absolutePath) : undefined;
							let content: (TextContent | ImageContent)[];
							let details: ReadToolDetails | undefined;
							if (mimeType) {
								// Read image as binary.
								const buffer = await ops.readFile(absolutePath);
								const processed = await processImage(buffer, mimeType, {
									autoResizeImages,
									resizeOptions: ctx?.model?.inputLimits?.images?.resize ?? fallbackResizeOptions,
								});
								// Name the file: after several reads the model cannot otherwise tell which image is which.
								const shown = path;
								if (!processed.ok) {
									const textNote = `Read image file ${shown} [${mimeType}]\n${processed.message}`;
									content = [{ type: "text", text: textNote }];
								} else {
									let textNote = `Read image file ${shown} [${processed.mimeType}]`;
									if (processed.hints.length > 0) textNote += `\n${processed.hints.join("\n")}`;
									content = [
										{ type: "text", text: textNote },
										{ type: "image", data: processed.data, mimeType: processed.mimeType },
									];
									if (ctx?.model && !ctx.model.input.includes("image")) {
										details = { imageUnsupportedByModel: ctx.model.id };
									}
								}
							} else {
								// Snapshot the state this text came from, so a later edit can say
								// whether the model is working from an outdated view of the file.
								let recordedHash: string | undefined;
								if (sessionId && isFullFileRead) recordedHash = await hashFullFile(absolutePath);
								if (stats) recordRead(absolutePath, { mtimeMs: stats.mtimeMs, size: stats.size });
								// Stream the file: only the page that will be shown is held in memory,
								// so offset/limit on a huge log no longer reads the whole log first.
								// Apply offset if specified. Convert from 1-indexed input to 0-based.
								const startLine = offset ? Math.max(0, offset - 1) : 0;
								const startLineDisplay = startLine + 1;
								// The reader stops once the page is full, so a `limit` read does not touch
								// the rest of the file. That leaves the file's line count unknowable here
								// (`totalFileLines === undefined`), and every notice below has to read
								// without it rather than claim a total it never counted.
								const page = ops.textOnlyThroughReadFile
									? pageBackendText((await ops.readFile(absolutePath)).toString("utf8"), {
											startLine,
											lineLimit: limit,
										})
									: await readLinePage(absolutePath, { startLine, lineLimit: limit, signal });
								const totalFileLines = page.totalLines;
								// Check if offset is out of bounds.
								if (totalFileLines !== undefined && startLine >= totalFileLines) {
									throw new Error(`Offset ${offset} is beyond end of file (${totalFileLines} lines total)`);
								}
								const pageLines = page.content.split("\n");
								// Apply truncation, respecting both line and byte limits.
								const truncation = truncateHead(page.content, limits);
								let outputText: string;
								if (truncation.firstLineExceedsLimit) {
									// First line alone exceeds the byte limit, and truncateHead never
									// returns part of a line, so there is no cheap way to show it. Say
									// which line it is and let the model decide (grep for a pattern
									// inside it, or edit around it) instead of handing out a shell
									// one-liner for what the read tool should have done.
									const firstLineSize = formatSize(Buffer.byteLength(pageLines[0] ?? "", "utf-8"));
									outputText = `[Line ${startLineDisplay} is ${firstLineSize}, exceeds the ${formatSize(limits.maxBytes)} read limit, so it cannot be shown in full. Search for a pattern inside it with the grep tool, or edit around it with offset=${startLineDisplay}.]`;
									details = { truncation };
								} else if (truncation.truncated) {
									// Truncation occurred. Build an actionable continuation notice.
									const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
									const nextOffset = endLineDisplay + 1;
									const shown = `Showing lines ${startLineDisplay}-${endLineDisplay}`;
									const stored = await storeToolResult(getAgentDir(), page.content, "read");
									outputText = truncation.content;
									const hint = `Full page saved to ${stored.path} (ref ${stored.ref}). Use recall_tool_result to read it`;
									if (truncation.truncatedBy === "lines") {
										outputText += `\n\n[${shown}${totalFileLines === undefined ? "" : ` of ${totalFileLines}`}. Use offset=${nextOffset} to continue.]\n${hint}`;
									} else {
										outputText += `\n\n[${shown}${totalFileLines === undefined ? "" : ` of ${totalFileLines}`} (${formatSize(limits.maxBytes)} limit). Use offset=${nextOffset} to continue.]\n${hint}`;
									}
									details = { truncation, toolResultRef: stored.ref };
								} else if (totalFileLines === undefined) {
									// The read stopped at the requested limit instead of reaching the end of
									// the file, so there is more to read. `totalFileLines` is undefined
									// exactly in that case.
									const nextOffset = startLine + page.lineCount + 1;
									outputText = `${truncation.content}\n\n[Stopped after ${page.lineCount} line(s) at the requested limit. Use offset=${nextOffset} to continue.]`;
								} else {
									// No truncation and no remaining user-limited content.
									outputText = truncation.content;
								}
								if (
									sessionId &&
									isFullFileRead &&
									recordedHash &&
									!truncation.truncated &&
									!truncation.firstLineExceedsLimit
								) {
									// A backend without `stat` still gets the guard: the hash is what
									// decides an unchanged re-read, and the size/mtime pair only feeds
									// the separate stale-read note.
									recordReadView(sessionId, absolutePath, {
										mtimeMs: stats?.mtimeMs ?? 0,
										size: stats?.size ?? 0,
										contentHash: recordedHash,
										generation,
									});
								}
								content = [{ type: "text", text: outputText }];
							}

							if (aborted) return;
							signal?.removeEventListener("abort", onAbort);
							resolve({ content, details });
						} catch (error: any) {
							signal?.removeEventListener("abort", onAbort);
							if (!aborted) reject(error);
						}
					})();
				},
			).then((result) => ({ ...result, structuredContent: toReadOutput(result.content) }));
		},
		...readRenderers,
	};
}

export function createReadTool(cwd: string, options?: ReadToolOptions): AgentTool<typeof readSchema> {
	return wrapToolDefinition(createReadToolDefinition(cwd, options));
}
