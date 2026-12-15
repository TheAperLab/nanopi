/**
 * What a gated `edit` or `write` call would change, computed without writing.
 *
 * The webui permission card shows the user a real diff before they approve a
 * file change; the arguments alone (an exact-text replacement list, or a whole
 * new file body) are not something a person can reasonably approve. The preview
 * reads the file the call targets and runs the same matcher the tool runs, so a
 * patch whose `oldText` no longer matches shows no preview at all instead of a
 * diff the tool would then fail to apply.
 */

import { readFileSync } from "node:fs";
import { splitBom } from "../../utils/text.ts";
import {
	applyEditsToNormalizedContent,
	decodeFileForEdit,
	type Edit,
	generateUnifiedPatch,
	normalizeToLF,
} from "./edit-diff.ts";
import { resolveToCwd } from "./path-utils.ts";

/** Past this length the patch is cut; the card says so. */
export const MAX_PREVIEW_PATCH_CHARS = 60_000;

export interface ChangePreview {
	/** Path as the call named it, which is what the card prints. */
	path: string;
	/** Unified patch between the file on disk and the state the call would leave. */
	patch: string;
	additions: number;
	deletions: number;
	/** The call creates the file (`write` with no file on disk yet). */
	created: boolean;
	/** The patch was cut at `MAX_PREVIEW_PATCH_CHARS`. */
	truncated: boolean;
}

function countChanges(patch: string): { additions: number; deletions: number } {
	let additions = 0;
	let deletions = 0;
	// The first two lines are the `--- a` / `+++ b` file headers, not changes.
	for (const line of patch.split("\n").slice(2)) {
		if (line.startsWith("+")) additions++;
		else if (line.startsWith("-")) deletions++;
	}
	return { additions, deletions };
}

function finish(path: string, patch: string, created: boolean): ChangePreview {
	const truncated = patch.length > MAX_PREVIEW_PATCH_CHARS;
	const shown = truncated ? patch.slice(0, MAX_PREVIEW_PATCH_CHARS) : patch;
	return { path, patch: shown, ...countChanges(shown), created, truncated };
}

/**
 * The diff a call would make, or undefined when there is nothing to preview: a
 * tool that does not change a single file, arguments that do not parse, or a
 * file the matcher cannot resolve (the tool reports that error itself).
 */
export function previewFileChange(toolName: string, args: unknown, cwd: string): ChangePreview | undefined {
	if (toolName !== "edit" && toolName !== "write") return undefined;
	if (!args || typeof args !== "object") return undefined;
	const record = args as { path?: unknown; content?: unknown; edits?: unknown };
	if (typeof record.path !== "string" || !record.path) return undefined;
	const path = record.path;
	const absolutePath = resolveToCwd(path, cwd);

	try {
		if (toolName === "write") {
			if (typeof record.content !== "string") return undefined;
			let existing = "";
			let created = false;
			try {
				existing = splitBom(decodeFileForEdit(readFileSync(absolutePath), path)).text;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
				created = true;
			}
			const content = normalizeToLF(existing);
			const next = normalizeToLF(record.content);
			return finish(path, generateUnifiedPatch(path, content, next), created);
		}

		if (!Array.isArray(record.edits) || record.edits.length === 0) return undefined;
		const edits: Edit[] = [];
		for (const item of record.edits) {
			if (!item || typeof item !== "object") return undefined;
			const { oldText, newText } = item as { oldText?: unknown; newText?: unknown };
			if (typeof oldText !== "string" || typeof newText !== "string") return undefined;
			edits.push({ oldText, newText });
		}
		const { text } = splitBom(decodeFileForEdit(readFileSync(absolutePath), path));
		const { baseContent, newContent } = applyEditsToNormalizedContent(normalizeToLF(text), edits, path);
		return finish(path, generateUnifiedPatch(path, baseContent, newContent), false);
	} catch {
		// Unreadable file, no such file, or `oldText` does not match: the tool itself
		// is the place that reports why, and the card falls back to the raw arguments.
		return undefined;
	}
}
