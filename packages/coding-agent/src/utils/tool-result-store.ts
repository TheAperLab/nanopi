/**
 * Persistent store for tool output too large to keep in the model context.
 *
 * Files are private to the user: output can contain secrets, and a predictable
 * name in a shared temp dir would let another local user pre-create the path.
 */

import { createHash, randomBytes } from "node:crypto";
import { link, mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";

/** All stored files live under `<agentDir>/tool-results`. */
export const TOOL_RESULT_STORE_DIR = "tool-results";
export const MAX_TOOL_RESULT_PAGE_BYTES = 50 * 1024;
export const DEFAULT_TOOL_RESULT_PAGE_BYTES = 8 * 1024;

/** Output can carry private data, so only the user may read these files. */
const STORE_FILE_MODE = 0o600;

export interface StoredToolResult {
	ref: string;
	path: string;
}

/** A ref is a lowercase name plus hex, so it cannot contain separators or `..`. */
export function isToolResultRef(ref: string): boolean {
	return /^[a-z0-9]{1,16}-[0-9a-f]{16}$/.test(ref);
}

export function getToolResultStoreDir(agentDir: string): string {
	return join(agentDir, TOOL_RESULT_STORE_DIR);
}

export function getToolResultPath(agentDir: string, ref: string): string {
	if (!isToolResultRef(ref)) throw new Error(`Invalid tool result ref: ${ref}`);
	return join(getToolResultStoreDir(agentDir), `${ref}.txt`);
}

/**
 * Store one result and return the ref used to recall it.
 *
 * The ref is derived from the content, not from randomness: the same output always produces the
 * same ref and path, so the model-visible placeholder is byte-stable across identical tool calls
 * and repeated runs. Byte-stable prefixes are what provider prompt caches key on, so a stable ref
 * keeps the cached prefix valid instead of invalidating it on every identical call.
 *
 * The store directory is private (0700) and files are owner-only (0600). On a content-hash hit the
 * existing file is reused only after its bytes match; a foreign or truncated file is an error, not
 * a reason to hand the model a different result than the one it asked to recall.
 */
export async function storeToolResult(agentDir: string, text: string, prefix: string): Promise<StoredToolResult> {
	const dir = getToolResultStoreDir(agentDir);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const label =
		prefix
			.replace(/[^a-z0-9]/gi, "")
			.slice(0, 16)
			.toLowerCase() || "tool";
	const digest = createHash("sha256").update(text, "utf-8").digest("hex").slice(0, 16);
	const ref = `${label}-${digest}`;
	const path = getToolResultPath(agentDir, ref);
	// Write a complete private temp file first, then link it into place. Hard-link is atomic:
	// the final path either appears fully written or stays absent, so a concurrent recall never
	// reads a half-written result. A colliding digest is verified before reuse rather than
	// trusted, since the ref alone cannot prove the bytes match.
	const tempPath = join(dir, `.${ref}-${randomBytes(8).toString("hex")}.tmp`);
	const handle = await open(tempPath, "wx", STORE_FILE_MODE);
	try {
		await handle.writeFile(text, "utf-8");
	} finally {
		await handle.close();
	}
	try {
		await link(tempPath, path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		const existing = await readFile(path, "utf-8");
		if (existing !== text) throw new Error(`Stored tool result ${ref} does not match its content hash`);
	} finally {
		await unlink(tempPath);
	}
	return { ref, path };
}

export interface ToolResultPage {
	text: string;
	totalBytes: number;
	startByte: number;
	endByte: number;
	truncated: boolean;
}

/** Read a page by position, advancing an unaligned offset to the next UTF-8 character. */
export async function readToolResult(
	agentDir: string,
	ref: string,
	offset = 0,
	maxBytes = DEFAULT_TOOL_RESULT_PAGE_BYTES,
): Promise<ToolResultPage> {
	const handle = await open(getToolResultPath(agentDir, ref), "r");
	try {
		const { size: totalBytes } = await handle.stat();
		const position = Math.min(totalBytes, Math.max(0, Math.floor(offset) || 0));
		// Four bytes guarantee progress on any UTF-8 character. Read up to three bytes
		// for an unaligned start and one lookahead byte for the trailing boundary.
		const limit = Math.min(MAX_TOOL_RESULT_PAGE_BYTES, Math.max(4, Math.floor(maxBytes) || 4));
		const buffer = Buffer.allocUnsafe(Math.min(totalBytes - position, limit + 4));
		let length = 0;
		while (length < buffer.length) {
			const { bytesRead } = await handle.read(buffer, length, buffer.length - length, position + length);
			if (bytesRead === 0) throw new Error("Stored tool result changed while reading");
			length += bytesRead;
		}
		const isContinuation = (index: number) => (buffer[index] & 0xc0) === 0x80;
		let start = 0;
		while (start < length && isContinuation(start)) start++;
		let end = Math.min(start + limit, length);
		while (end > start && end < length && isContinuation(end)) end--;
		return {
			text: buffer.toString("utf-8", start, end),
			totalBytes,
			startByte: position + start,
			endByte: position + end,
			truncated: position + end < totalBytes,
		};
	} finally {
		await handle.close();
	}
}
