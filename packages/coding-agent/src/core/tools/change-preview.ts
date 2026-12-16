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

import { readFileSync, statSync } from "node:fs";
import { splitBom } from "../../utils/text.ts";
import {
	applyEditsToNormalizedContent,
	decodeFileForEdit,
	type Edit,
	generateBoundedUnifiedPatch,
	generateUnifiedPatch,
	normalizeToLF,
} from "./edit-diff.ts";
import { resolveToCwd } from "./path-utils.ts";

/** Past this length the patch is cut; the card says so. */
export const MAX_PREVIEW_PATCH_CHARS = 60_000;

/**
 * Past this size a side of the diff is not diffed at all: the card shows the
 * arguments.
 *
 * `MAX_PREVIEW_PATCH_CHARS` bounds the patch that comes back, not the work that
 * produces it. The whole preview is synchronous on the daemon's single event
 * loop, and the read is the cheap part: matching N edits against a file costs
 * ~4 ms per edit at 256 KiB and ~70 ms per edit at 1 MiB (measured). 256 KiB
 * covers the largest source file in this repo (238 KB) with room to spare.
 */
export const MAX_PREVIEW_FILE_BYTES = 256 * 1024;

/**
 * How far Myers may go before the preview gives up: the edit distance, in lines.
 *
 * A whole-file rewrite is O(ND) with D near N, and measured 46 s for a 1 MiB file
 * whose every line differs - the size cap alone does not catch it. A real edit is
 * a handful of lines, and reaching 1000 changed lines already means the patch is
 * far past `MAX_PREVIEW_PATCH_CHARS`. Calling off there costs ~90 ms worst case.
 */
export const MAX_PREVIEW_EDIT_DISTANCE = 1000;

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

/**
 * Both sides of a change in full, for an editor shell that opens the change in
 * its own diff view: the card's preview patch is cut to `MAX_PREVIEW_PATCH_CHARS`,
 * and a native diff editor wants the whole new text rather than a patch.
 */
export interface FileChangeText {
	/** Path as the call named it. */
	path: string;
	/** Content the call would replace; empty when the call creates the file. */
	before: string;
	/** Content the call would leave behind. */
	after: string;
	/** The call creates the file. */
	created: boolean;
}

/** The file on disk and the state the call would leave, or undefined when there is nothing to show. */
interface ChangeSides {
	path: string;
	before: string;
	after: string;
	created: boolean;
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

/** The patch, or undefined when the diff would cost more than it is worth. */
function boundedPatch(path: string, before: string, after: string): string | undefined {
	return generateBoundedUnifiedPatch(path, before, after, MAX_PREVIEW_EDIT_DISTANCE);
}

/**
 * The card's preview, or undefined when the patch carries no change at all: a
 * `write` of the file's current content diffs to just the two file headers, and
 * a card showing that empty box would hide the arguments behind nothing to review.
 * The `edit` path already lands here, the matcher throws "No changes made".
 */
function finish(path: string, patch: string, created: boolean): ChangePreview | undefined {
	const truncated = patch.length > MAX_PREVIEW_PATCH_CHARS;
	const shown = truncated ? patch.slice(0, MAX_PREVIEW_PATCH_CHARS) : patch;
	const counts = countChanges(shown);
	if (counts.additions + counts.deletions === 0) return undefined;
	return { path, patch: shown, ...counts, created, truncated };
}

/**
 * The two texts a call changes between, or undefined when the call cannot be
 * turned into one: a tool that does not change a single file, arguments that do
 * not parse, a file the matcher cannot resolve (the tool reports that error
 * itself), or a side past `MAX_PREVIEW_FILE_BYTES`.
 */
function changeSides(toolName: string, args: unknown, cwd: string): ChangeSides | undefined {
	if (toolName !== "edit" && toolName !== "write") return undefined;
	if (!args || typeof args !== "object") return undefined;
	const record = args as { path?: unknown; content?: unknown; edits?: unknown };
	if (typeof record.path !== "string" || !record.path) return undefined;
	const path = record.path;
	const absolutePath = resolveToCwd(path, cwd);

	// A file past the cap is not read: `write` to a huge file and `edit` in one are
	// both a synchronous whole-file read away from the event loop stalling. A
	// missing file stats as ENOENT and is a creation, not a skip.
	try {
		if (statSync(absolutePath).size > MAX_PREVIEW_FILE_BYTES) return undefined;
	} catch {
		// No file yet, or unreadable: what happens next decides.
	}

	try {
		if (toolName === "write") {
			if (typeof record.content !== "string") return undefined;
			// The body is the other side of the same diff, and `statSync` above
			// says nothing about it.
			if (Buffer.byteLength(record.content) > MAX_PREVIEW_FILE_BYTES) return undefined;
			let existing = "";
			let created = false;
			try {
				existing = decodeFileForEdit(readFileSync(absolutePath), path);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
				created = true;
			}
			// Neither side is normalized: `write` stores the body as given, so a CRLF
			// file overwritten with LF content really does change every line, and the
			// card has to show that rather than a patch it would not write.
			return { path, before: existing, after: record.content, created };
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
		return { path, before: baseContent, after: newContent, created: false };
	} catch {
		// Unreadable file, no such file, or `oldText` does not match: the tool itself
		// is the place that reports why, and the card falls back to the raw arguments.
		return undefined;
	}
}

/** A patch between the two sides: the empty-file case is all additions and needs no diff work. */
function patchFor(sides: ChangeSides): string | undefined {
	return sides.before === ""
		? generateUnifiedPatch(sides.path, sides.before, sides.after)
		: boundedPatch(sides.path, sides.before, sides.after);
}

/**
 * The diff a call would make, or undefined when there is nothing to preview: a
 * tool that does not change a single file, arguments that do not parse, a file
 * the matcher cannot resolve (the tool reports that error itself), a change that
 * is a no-op (`write` of the content already on disk), or a diff past
 * `MAX_PREVIEW_FILE_BYTES` / `MAX_PREVIEW_EDIT_DISTANCE`, where the card shows the
 * arguments instead.
 */
export function previewFileChange(toolName: string, args: unknown, cwd: string): ChangePreview | undefined {
	const sides = changeSides(toolName, args, cwd);
	if (sides === undefined) return undefined;
	const patch = patchFor(sides);
	return patch === undefined ? undefined : finish(sides.path, patch, sides.created);
}

/**
 * Both sides of a call's change in full, or undefined when there is nothing to
 * show: the same cases as `previewFileChange`, plus a change that leaves the
 * file as it is (`write` of the current content), which would be an empty diff
 * view.
 */
export function fileChangeText(toolName: string, args: unknown, cwd: string): FileChangeText | undefined {
	const sides = changeSides(toolName, args, cwd);
	if (sides === undefined || sides.before === sides.after) return undefined;
	return { path: sides.path, before: sides.before, after: sides.after, created: sides.created };
}
