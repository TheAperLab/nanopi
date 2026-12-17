/** Streaming content fingerprint for the read tool's unchanged-file guard. */

import { createHash } from "node:crypto";
import { closeSync, constants, createReadStream, fstatSync, openSync, readSync, statSync } from "node:fs";
import type { FileApproval } from "@nanopi/pi-extra";

export const MAX_PREVIEW_FILE_BYTES = 256 * 1024;

/** SHA-256 of a file's bytes without loading the whole file into memory. */
export async function hashFileSha256(absolutePath: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(absolutePath)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}

/** Skip special files before opening, then bound the read on the opened descriptor. */
export function readFileForApproval(path: string, maxBytes = MAX_PREVIEW_FILE_BYTES): Buffer | undefined {
	let fd: number | undefined;
	try {
		if (!statSync(path).isFile()) throw new Error("The target is not a regular file");
		fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > maxBytes) throw new Error("Cannot preview this file");
		const buffer = Buffer.allocUnsafe(stat.size + 1);
		let offset = 0;
		while (offset < buffer.length) {
			const count = readSync(fd, buffer, offset, buffer.length - offset, null);
			if (count === 0) return buffer.subarray(0, offset);
			offset += count;
		}
		throw new Error("File grew while it was being read");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

export function fileVersion(bytes: Buffer | undefined): string | null {
	return bytes === undefined ? null : createHash("sha256").update(bytes).digest("hex");
}

/** Called with the mutation queue held, immediately before using the approved arguments. */
export function verifyFileApproval(path: string, approval: FileApproval): void {
	try {
		if (path === approval.path && fileVersion(readFileForApproval(path)) === approval.version) return;
	} catch {
		// An unreadable or oversized target cannot be verified either.
	}
	throw new Error("The approved change was not applied: the file changed on disk since the diff was shown.");
}
