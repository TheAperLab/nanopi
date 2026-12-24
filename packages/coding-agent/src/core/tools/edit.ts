import type { AgentTool } from "@nanopi/pi-agent-core";
import { extraBridge } from "@nanopi/pi-extra";

declare const NANOPI_BUILD_PLUGIN: boolean | undefined;

// Inlined at build time when NANOPI_BUILD_PLUGIN is defined.
import { constants } from "fs";
import { access as fsAccess, readFile as fsReadFile, stat as fsStat, writeFile as fsWriteFile } from "fs/promises";
import { type Static, Type } from "typebox";
import { splitBom } from "../../utils/text.ts";
import type { ModuleContext, ToolDefinition } from "../modules/types.ts";
import {
	applyEditsToNormalizedContent,
	applyReplacementsToOriginal,
	decodeFileForEdit,
	type Edit,
	generateDiffString,
	generateUnifiedPatch,
	normalizeToLF,
} from "./edit-diff.ts";
import { verifyFileApproval } from "./file-hash.ts";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { resolveToCwd } from "./path-utils.ts";
import { clearReadViewsForPath, describeStaleRead, recordRead } from "./read-snapshot.ts";
import { type EditRenderState, editRenderers } from "./renderers/edit.ts";
import { registerFileApprovalConsumer, wrapToolDefinition } from "./tool-definition-wrapper.ts";

const replaceEditSchema = Type.Object(
	{
		oldText: Type.String({ description: "Exact text to replace, unique in the original file" }),
		newText: Type.String({ description: "Replacement text" }),
	},
	{},
);

const editSchema = Type.Object(
	{
		path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
		edits: Type.Array(replaceEditSchema, { description: "Replacements, each matched against the original file" }),
	},
	{},
);

export const editToolSystemPromptContribution = {
	snippet: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
	guidelines: ["Use edit for precise changes; batch separate locations in one file into one call"],
} as const;

export type EditToolInput = Static<typeof editSchema>;
type LegacyEditToolInput = EditToolInput & {
	oldText?: unknown;
	newText?: unknown;
};

type SingleEditInput = { oldText: string; newText: string };

function isSingleEditInput(value: unknown): value is SingleEditInput {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}

	const edit = value as Record<string, unknown>;
	return typeof edit.oldText === "string" && typeof edit.newText === "string";
}

export interface EditToolDetails {
	/** Display-oriented diff of the changes made */
	diff: string;
	/** Standard unified patch of the changes made */
	patch: string;
	/** Line number of the first change in the new file (for editor navigation) */
	firstChangedLine?: number;
	/** Set when the file changed on disk since the model last read it. Advisory, not a failure. */
	staleRead?: string;
}

/**
 * Pluggable operations for the edit tool.
 * Override these to delegate file editing to remote systems (for example SSH).
 */
export interface EditOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/** Write content to a file */
	writeFile: (absolutePath: string, content: string) => Promise<void>;
	/** Check if file is readable and writable (throw if not) */
	access: (absolutePath: string) => Promise<void>;
	/** Stat the file for the advisory stale-read check. Omitted means "no check". */
	stat?: (absolutePath: string) => Promise<{ size: number; mtimeMs: number }>;
}

const defaultEditOperations: EditOperations = {
	readFile: (path) => fsReadFile(path),
	writeFile: (path, content) => fsWriteFile(path, content, "utf-8"),
	access: (path) => fsAccess(path, constants.R_OK | constants.W_OK),
	stat: (path) => fsStat(path),
};

export interface EditToolOptions {
	/** Workspace identity for paths that do not belong to the local filesystem. */
	workspace?: string;
	/** Resolve a workspace path belonging to a custom filesystem. */
	resolvePath?: (path: string) => string;
	/** Check approval against the same filesystem that will be edited. */
	verifyApproval?: (
		path: string,
		approval: NonNullable<ReturnType<typeof extraBridge.takeFileApproval>>,
	) => Promise<void>;
	/** Custom operations for file editing. Default: local filesystem */
	operations?: EditOperations;
}

function prepareEditArguments(input: unknown): EditToolInput {
	if (!input || typeof input !== "object") {
		return input as EditToolInput;
	}

	const args = input as Record<string, unknown>;

	// Some models (Opus 4.6, GLM-5.1) send edits as a JSON string instead of an array.
	// Others send a single edit object instead of a one-element edits array.
	if (typeof args.edits === "string") {
		try {
			const parsed = JSON.parse(args.edits);
			if (Array.isArray(parsed)) {
				args.edits = parsed;
			} else if (isSingleEditInput(parsed)) {
				args.edits = [parsed];
			}
		} catch {}
	} else if (isSingleEditInput(args.edits)) {
		args.edits = [args.edits];
	}

	const legacy = args as LegacyEditToolInput;
	if (typeof legacy.oldText !== "string" || typeof legacy.newText !== "string") {
		return args as EditToolInput;
	}

	const edits = Array.isArray(legacy.edits) ? [...legacy.edits] : [];
	edits.push({ oldText: legacy.oldText, newText: legacy.newText });
	const { oldText: _oldText, newText: _newText, ...rest } = legacy;
	return { ...rest, edits } as EditToolInput;
}

function validateEditInput(input: EditToolInput): { path: string; edits: Edit[] } {
	if (!Array.isArray(input.edits) || input.edits.length === 0) {
		throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
	}
	return { path: input.path, edits: input.edits };
}

export function createEditToolDefinition(
	cwd: string,
	options?: EditToolOptions,
): ToolDefinition<typeof editSchema, EditToolDetails | undefined, EditRenderState> {
	const ops = options?.operations ?? defaultEditOperations;
	const definition: ToolDefinition<typeof editSchema, EditToolDetails | undefined, EditRenderState> = {
		name: "edit",
		label: "edit",
		description:
			"Edit a file by exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file; merge nearby changes into one edit.",
		promptSnippet: editToolSystemPromptContribution.snippet,
		promptGuidelines: [...editToolSystemPromptContribution.guidelines],
		parameters: editSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		renderShell: "self",
		prepareArguments: prepareEditArguments,
		async execute(_toolCallId, input: EditToolInput, signal?: AbortSignal, _onUpdate?, ctx?: ModuleContext) {
			const { path, edits } = validateEditInput(input);
			const approval = extraBridge.available ? extraBridge.takeFileApproval(input) : undefined;
			const approvedContent =
				typeof NANOPI_BUILD_PLUGIN === "undefined" || NANOPI_BUILD_PLUGIN ? approval?.content : undefined;
			const absolutePath = options?.resolvePath?.(path) ?? resolveToCwd(path, ctx?.cwd || cwd);

			const target = options?.workspace ? { workspace: options.workspace, path: absolutePath } : absolutePath;
			return withFileMutationQueue(target, async () => {
				// Do not reject from an abort event listener here: that would release the
				// mutation queue while an in-flight filesystem operation may still finish.
				// Checking signal.aborted after each await observes the same aborts while
				// keeping the queue locked until the current operation has settled.
				const throwIfAborted = (): void => {
					if (signal?.aborted) throw new Error("Operation aborted");
				};

				throwIfAborted();
				if (approval) {
					if (options?.verifyApproval) await options.verifyApproval(absolutePath, approval);
					else verifyFileApproval(absolutePath, approval);
				}

				// Check if file exists.
				try {
					await ops.access(absolutePath);
				} catch (error: unknown) {
					throwIfAborted();
					const errorMessage =
						error instanceof Error && "code" in error ? `Error code: ${error.code}` : String(error);
					throw new Error(`Could not edit file: ${path}. ${errorMessage}.`);
				}
				throwIfAborted();

				// The state the matched text came from. Taking it before the read means a
				// write landing in between shows up as a change, which is the safe
				// direction for an advisory hint.
				const snapshot = await ops.stat?.(absolutePath).catch(() => undefined);
				const buffer = await ops.readFile(absolutePath);
				const rawContent = decodeFileForEdit(buffer, path);
				throwIfAborted();

				// Advisory staleness check: the model may be matching against text it
				// read before someone else wrote the file. Cheap to compute and never
				// blocks - the edit can still be exactly right.
				const staleRead = snapshot ? describeStaleRead(absolutePath, snapshot) : undefined;

				// Strip BOM before matching. The model will not include an invisible BOM in oldText.
				const { bom, text: content } = splitBom(rawContent);
				const normalizedContent = normalizeToLF(content);
				const applied =
					approvedContent === undefined
						? applyEditsToNormalizedContent(normalizedContent, edits, path)
						: undefined;
				const baseContent = applied?.baseContent ?? rawContent;
				const newContent = applied?.newContent ?? approvedContent ?? rawContent;
				throwIfAborted();

				// Write through the original text so lines the edits did not touch keep their own
				// line endings, instead of the whole file being rewritten to the first one seen.
				const finalContent = applied
					? bom + applyReplacementsToOriginal(content, applied.replacementBaseContent, applied.replacements)
					: newContent;
				if (approval && !options?.verifyApproval) verifyFileApproval(absolutePath, approval);
				await ops.writeFile(absolutePath, finalContent);
				throwIfAborted();
				// The model now knows exactly what this file contains, so a later
				// `edit` in the same session should not compare against the stale state.
				const written = await ops.stat?.(absolutePath).catch(() => undefined);
				if (written) recordRead(absolutePath, written);
				clearReadViewsForPath(absolutePath);

				const diffResult = generateDiffString(baseContent, newContent);
				const patch = generateUnifiedPatch(path, baseContent, newContent);
				return {
					content: [
						{
							type: "text",
							text: `Successfully replaced ${edits.length} block(s) in ${path}.${staleRead ? `\n\nNote: ${staleRead}.` : ""}`,
						},
					],
					details: {
						diff: diffResult.diff,
						patch,
						firstChangedLine: diffResult.firstChangedLine,
						staleRead,
					},
				};
			});
		},
		...editRenderers,
	};
	return registerFileApprovalConsumer(definition);
}

export function createEditTool(cwd: string, options?: EditToolOptions): AgentTool<typeof editSchema> {
	return wrapToolDefinition(createEditToolDefinition(cwd, options));
}
