/**
 * Output files: files nanopi writes so the model can use output it was not shown in full, such as the
 * full text of truncated tool output and images shown by tools. Every output file is created here,
 * so where they are stored can change in one place. Today they go to the OS temp directory.
 */

import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Output can carry private data, so only the user may read the files. */
const OUTPUT_FILE_MODE = 0o600;

/** A new, unused path: `<dir>/<prefix>-<random hex><extension>`. `extension` includes the dot. */
function createOutputFilePath(prefix: string, extension: string): string {
	return join(tmpdir(), `${prefix}-${randomBytes(8).toString("hex")}${extension}`);
}

/** Write `data` to a new output file and return its path. */
export async function writeOutputFile(prefix: string, extension: string, data: string | Uint8Array): Promise<string> {
	const path = createOutputFilePath(prefix, extension);
	// `wx` never follows a link someone else placed at the path.
	await writeFile(path, data, { mode: OUTPUT_FILE_MODE, flag: "wx" });
	return path;
}

export type OutputFileResult = { kind: "saved"; path: string } | { kind: "failed"; error: string };

export interface OutputFileStream {
	/** A saved file is complete once close() resolves. */
	readonly result: OutputFileResult;
	write(data: string | Uint8Array): void;
	close(): Promise<OutputFileResult>;
}

/** Keep file errors separate from the command that produced the output. */
export function createOutputFileStream(prefix: string, extension: string): OutputFileStream {
	const path = createOutputFilePath(prefix, extension);
	const stream = createWriteStream(path, { mode: OUTPUT_FILE_MODE, flags: "wx" });
	let result: OutputFileResult = { kind: "saved", path };
	let opened = false;
	let removed: Promise<void> | undefined;
	stream.once("open", () => {
		opened = true;
	});
	stream.on("error", (error) => {
		if (result.kind === "saved") result = { kind: "failed", error: error.message };
		// A failed exclusive open may point at someone else's file.
		if (opened) removed ??= rm(path, { force: true }).catch(() => {});
	});
	// Closing the descriptor can report a delayed write failure after `finish`.
	const closed = new Promise<void>((resolve) => stream.once("close", resolve));
	return {
		get result() {
			return result;
		},
		write(data) {
			if (result.kind === "saved" && stream.writable) stream.write(data);
		},
		async close() {
			if (stream.writable) stream.end();
			await closed;
			await removed;
			return result;
		},
	};
}
