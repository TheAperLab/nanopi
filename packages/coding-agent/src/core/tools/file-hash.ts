/** Streaming content fingerprint for the read tool's unchanged-file guard. */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

/** SHA-256 of a file's bytes without loading the whole file into memory. */
export async function hashFileSha256(absolutePath: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(absolutePath)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}
