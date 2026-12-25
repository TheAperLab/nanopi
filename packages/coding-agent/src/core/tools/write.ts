import type { AgentTool } from "@nanopi/pi-agent-core";
import { extraBridge } from "@nanopi/pi-extra";

declare const NANOPI_BUILD_PLUGIN: boolean | undefined;

// Inlined at build time when NANOPI_BUILD_PLUGIN is defined.
import { mkdir as fsMkdir, writeFile as fsWriteFile } from "fs/promises";
import { dirname } from "path";
import { type Static, Type } from "typebox";
import type { ModuleContext, ToolDefinition } from "../modules/types.ts";
import { generateBoundedDiffString } from "./edit-diff.ts";
import { verifyFileApproval } from "./file-hash.ts";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { resolveToCwd } from "./path-utils.ts";
import { clearReadViewsForPath } from "./read-snapshot.ts";
import { writeRenderers } from "./renderers/write.ts";
import { registerFileApprovalConsumer, wrapToolDefinition } from "./tool-definition-wrapper.ts";

const writeSchema = Type.Object({
	path: Type.String({ description: "Path to the file to write (relative or absolute)" }),
	content: Type.String({ description: "Content to write to the file" }),
});

// Tokenizing the input and formatting the diff also run synchronously.
const MAX_WRITE_DIFF_INPUT_CHARS = 256 * 1024;
const WRITE_DIFF_BUDGET = { maxEditLength: 1000, timeout: 50 };

export const writeToolSystemPromptContribution = {
	snippet: "Create or overwrite files",
	guidelines: ["Use write only for new files or complete rewrites."],
} as const;

export type WriteToolInput = Static<typeof writeSchema>;

export interface WriteToolDetails {
	diff: string;
}

/**
 * Pluggable operations for the write tool.
 * Override these to delegate file writing to remote systems (for example SSH).
 */
export interface WriteOperations {
	/** Write content to a file. A backend may return the previous content from publication. */
	writeFile: (absolutePath: string, content: string) => Promise<void> | Promise<string | undefined>;
	/** Create directory recursively */
	mkdir: (dir: string) => Promise<void>;
}

const defaultWriteOperations: WriteOperations = {
	writeFile: (path, content) => fsWriteFile(path, content, "utf-8"),
	mkdir: (dir) => fsMkdir(dir, { recursive: true }).then(() => {}),
};

export interface WriteToolOptions {
	/** Workspace identity for paths that do not belong to the local filesystem. */
	workspace?: string;
	/** Resolve a workspace path belonging to a custom filesystem. */
	resolvePath?: (path: string) => string;
	/** Check approval against the same filesystem that will be written. */
	verifyApproval?: (
		path: string,
		approval: NonNullable<ReturnType<typeof extraBridge.takeFileApproval>>,
	) => Promise<void>;
	/** Custom operations for file writing. Default: local filesystem */
	operations?: WriteOperations;
}

export function createWriteToolDefinition(
	cwd: string,
	options?: WriteToolOptions,
): ToolDefinition<typeof writeSchema, WriteToolDetails | undefined> {
	const ops = options?.operations ?? defaultWriteOperations;
	const definition: ToolDefinition<typeof writeSchema, WriteToolDetails | undefined> = {
		name: "write",
		label: "write",
		description: "Write content to a file, creating parent directories; overwrites an existing file.",
		promptSnippet: writeToolSystemPromptContribution.snippet,
		promptGuidelines: [...writeToolSystemPromptContribution.guidelines],
		parameters: writeSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(_toolCallId, input: WriteToolInput, signal?: AbortSignal, _onUpdate?, ctx?: ModuleContext) {
			const { path, content } = input;
			const approval = extraBridge.available ? extraBridge.takeFileApproval(input) : undefined;
			const approvedContent =
				typeof NANOPI_BUILD_PLUGIN === "undefined" || NANOPI_BUILD_PLUGIN ? approval?.content : undefined;
			const absolutePath = options?.resolvePath?.(path) ?? resolveToCwd(path, ctx?.cwd || cwd);
			const dir = dirname(absolutePath);
			const target = options?.workspace ? { workspace: options.workspace, path: absolutePath } : absolutePath;
			const writtenContent = approvedContent ?? content;
			const previousContent = await withFileMutationQueue(target, async () => {
				// Do not reject from an abort event listener here: that would release the
				// mutation queue while an in-flight filesystem operation may still finish.
				// Checking signal.aborted after each await observes the same aborts while
				// keeping the queue locked until the current operation has settled.
				const throwIfAborted = (): void => {
					if (signal?.aborted) throw new Error("Operation aborted");
				};

				throwIfAborted();
				// Create parent directories if needed.
				await ops.mkdir(dir);
				throwIfAborted();

				// Write the file contents.
				if (approval) {
					if (options?.verifyApproval) await options.verifyApproval(absolutePath, approval);
					else verifyFileApproval(absolutePath, approval);
				}
				const replacedContent = await ops.writeFile(absolutePath, writtenContent);
				throwIfAborted();
				clearReadViewsForPath(absolutePath);
				return replacedContent;
			});
			const preview =
				typeof previousContent === "string" &&
				previousContent.length + writtenContent.length <= MAX_WRITE_DIFF_INPUT_CHARS
					? generateBoundedDiffString(previousContent, writtenContent, WRITE_DIFF_BUDGET)
					: undefined;
			return {
				content: [{ type: "text", text: `Successfully wrote to ${path}` }],
				details: preview && { diff: preview.diff },
			};
		},
		...writeRenderers,
	};
	return registerFileApprovalConsumer(definition);
}

export function createWriteTool(cwd: string, options?: WriteToolOptions): AgentTool<typeof writeSchema> {
	return wrapToolDefinition(createWriteToolDefinition(cwd, options));
}
