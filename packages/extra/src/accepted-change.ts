/**
 * What the user approved in an editor's diff view, applied to the call's arguments.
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
 * A text that cannot be applied is a refusal, not a fallback: running the
 * model's version after the user approved a different text would write
 * something nobody approved.
 */

import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

/** Past this the accepted text is refused: a diff view is not a bulk transfer path. */
export const MAX_ACCEPTED_CHARS = 1_000_000;

/** Either the arguments to run with, or why the accepted text cannot be applied. */
export type AcceptedChange = { ok: true; args: unknown } | { ok: false; reason: string };

function stripBom(text: string): string {
	return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function toLF(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * The arguments `toolName` should run with, given the text the user accepted.
 *
 * Only `edit` and `write` change a single file's text, which is what a diff view
 * shows; any other tool is refused, because there is nothing in its arguments
 * the accepted text could mean.
 */
export function withAcceptedContent(toolName: string, input: unknown, accepted: string, cwd: string): AcceptedChange {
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
	if (toolName === "write") return { ok: true, args: { ...args, content: accepted } };
	if (toolName === "edit") {
		const absolute = isAbsolute(args.path) ? args.path : resolve(cwd, args.path);
		let original: string;
		try {
			original = toLF(stripBom(readFileSync(absolute, "utf8")));
		} catch (error) {
			return {
				ok: false,
				reason: `could not read ${args.path} to apply the accepted change: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		// The edit tool refuses an empty `oldText`, and an empty file has nothing to
		// replace: an accepted text for one is a change the tool cannot express.
		if (original.length === 0) {
			return {
				ok: false,
				reason: `${args.path} is empty on disk, so an accepted text cannot be applied as an edit`,
			};
		}
		return { ok: true, args: { ...args, edits: [{ oldText: original, newText: toLF(accepted) }] } };
	}
	return {
		ok: false,
		reason: `${toolName} is not a single-file change, so there is nothing to apply the accepted text to`,
	};
}
