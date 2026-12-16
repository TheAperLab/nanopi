/**
 * Argument preparation for consumers of the standalone extra package.
 *
 * The approval gate answers an `edit`/`write` call twice over: the card's allow
 * button approves the call as the model wrote it, and an editor's diff view (the
 * VS Code shell) can approve a change the user corrected before accepting. The
 * corrected text arrives as one string, and the tool still has to be the one
 * that writes it: rewriting the arguments keeps the tool's own write path
 * (mutation queue, BOM and line-ending handling, read bookkeeping) in charge
 * instead of adding a second writer next to it.
 *
 * `write` takes the text verbatim. `edit` has no "replace the whole file" form,
 * so the whole current file becomes the one replacement's `oldText`: the edit
 * tool matches it exactly once by construction, and its line-ending mapping then
 * writes the accepted text the way the tool writes any edit.
 *
 * The left side of the diff (`shown`) is the only record of what the user
 * approved against. A call whose file has moved since the diff was drawn (the
 * model wrote the file again in the same turn, or another process did) would
 * have the accepted text laid over changes nobody saw; comparing the file on
 * disk with `shown` turns that into a refusal rather than a rewrite.
 *
 * A text that cannot be applied is a refusal, not a fallback: running the
 * model's version after the user approved a different text would write
 * something nobody approved.
 */

import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

/** Past this the accepted text is refused: a diff view is not a bulk transfer path. */
export const MAX_ACCEPTED_CHARS = 1_000_000;

/** The server's exact snapshot, with null reserved for a file that did not exist. */
export interface FileApproval {
	path: string;
	version: string | null;
	content?: string;
}

/** Either the arguments to run with, or why the accepted text cannot be applied. */
export type AcceptedChange = { ok: true; args: unknown } | { ok: false; reason: string };

/**
 * Decode a file the way the edit tool does: UTF-8, fatal, BOM kept.
 *
 * The tool refuses a file that is not valid UTF-8 (UTF-16, Windows-1252, GBK)
 * because writing it back as UTF-8 would corrupt it. Decoding it as `utf8`
 * here would turn the same file into U+FFFD and make the comparison below
 * meaningless.
 */
function decodeForEdit(buffer: Uint8Array, path: string): string {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
	} catch {
		throw new Error(
			`${path} is not valid UTF-8 (for example UTF-16, or a legacy encoding), so the edit tool would refuse to write it`,
		);
	}
}

function splitBom(text: string): { bom: string; text: string } {
	return text.startsWith("\uFEFF") ? { bom: "\uFEFF", text: text.slice(1) } : { bom: "", text };
}

function stripBom(text: string): string {
	return splitBom(text).text;
}

function toLF(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * The arguments `toolName` should run with, given the text the user accepted
 * and the text the diff showed on its left side.
 *
 * Only `edit` and `write` change a single file's text, which is what a diff view
 * shows; any other tool is refused, because there is nothing in its arguments
 * the accepted text could mean.
 *
 * `shown` is the left side of the diff the user approved: the file's text at
 * the moment the change was drawn. The call is applied only if the file on disk
 * still holds that text — the tool would be writing over something nobody saw
 * otherwise.
 *
 * @deprecated The Web UI carries FileApproval into the executing tool so the
 * target's exact version is verified within the file mutation queue.
 */
export function withAcceptedContent(
	toolName: string,
	input: unknown,
	accepted: string,
	cwd: string,
	shown?: string,
): AcceptedChange {
	if (accepted.length > MAX_ACCEPTED_CHARS) {
		return {
			ok: false,
			reason: `the accepted change is ${accepted.length} characters, past the ${MAX_ACCEPTED_CHARS} cap`,
		};
	}
	if (!input || typeof input !== "object") {
		return { ok: false, reason: `the ${toolName} call has no arguments to apply the accepted change to` };
	}
	const args = input as Record<string, unknown>;
	if (typeof args.path !== "string" || !args.path) {
		return {
			ok: false,
			reason: `the ${toolName} call names no file, so there is nowhere to apply the accepted change`,
		};
	}
	if (toolName !== "write" && toolName !== "edit") {
		return {
			ok: false,
			reason: `${toolName} is not a single-file change, so there is nothing to apply the accepted text to`,
		};
	}
	const absolute = isAbsolute(args.path) ? args.path : resolve(cwd, args.path);
	// A file that does not exist reads as absent: `write` creating it is a
	// change the diff showed with an empty left side, and an `edit` on it has
	// nothing to replace.
	let original: string | undefined;
	try {
		original = decodeForEdit(readFileSync(absolute), args.path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			return {
				ok: false,
				reason: `could not read ${args.path} to apply the accepted change: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}
	if (shown !== undefined && toLF(stripBom(original ?? "")) !== toLF(stripBom(shown))) {
		return {
			ok: false,
			reason: `${args.path} changed on disk since the diff was shown, so the accepted text would overwrite a version nobody saw`,
		};
	}
	if (toolName === "write") return { ok: true, args: { ...args, content: accepted } };
	if (original === undefined) {
		return {
			ok: false,
			reason: `${args.path} does not exist, so an accepted text cannot be applied as an edit`,
		};
	}
	// The edit tool refuses an empty `oldText`, and an empty file has nothing to
	// replace: an accepted text for one is a change the tool cannot express.
	const text = toLF(stripBom(original));
	if (text.length === 0) {
		return {
			ok: false,
			reason: `${args.path} is empty on disk, so an accepted text cannot be applied as an edit`,
		};
	}
	// The edit tool matches `oldText` against a line-normalized file and writes
	// the replacement through its line-ending mapping. The whole file is the one
	// replacement: it matches by construction, and the tool keeps the endings of
	// the lines the text does not touch.
	return { ok: true, args: { ...args, edits: [{ oldText: text, newText: toLF(accepted) }] } };
}
