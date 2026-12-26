/**
 * Bash command execution with streaming support and cancellation.
 *
 * This module provides a unified bash execution implementation used by:
 * - AgentSession.executeBash() for interactive and RPC modes
 * - Direct calls from modes that need bash execution
 */

import { splitIncompleteAnsiSuffix, stripAnsi } from "../utils/ansi.ts";
import { createOutputFileStream, type OutputFileResult, type OutputFileStream } from "../utils/output-files.ts";
import { sanitizeBinaryOutput } from "../utils/shell.ts";
import type { BashOperations } from "./tools/bash.ts";
import { resolveTruncationLimits, type TruncationLimits, truncateTail } from "./tools/truncate.ts";

// ============================================================================
// Types
// ============================================================================

export interface BashExecutorOptions {
	/** Callback for streaming output chunks (already sanitized) */
	onChunk?: (chunk: string) => void;
	/** AbortSignal for cancellation */
	signal?: AbortSignal;
	/** Limits the returned output is cut to. Defaults to the built-in tool output limits. */
	limits?: Partial<TruncationLimits>;
}

export interface BashResult {
	/** Combined stdout + stderr output (sanitized, possibly truncated) */
	output: string;
	/** Process exit code (undefined if killed/cancelled) */
	exitCode: number | undefined;
	/** Whether the command was cancelled via signal */
	cancelled: boolean;
	/** Whether the output was truncated */
	truncated: boolean;
	/** Path to temp file containing full output (if output exceeded truncation threshold) */
	fullOutputPath?: string;
	/** Why full output could not be saved, when the temporary file failed. */
	fullOutputError?: string;
}

// ============================================================================
// Implementation
// ============================================================================

/**
 * Execute a bash command using custom BashOperations.
 * Used for remote execution (SSH, containers, etc.).
 */
export async function executeBashWithOperations(
	command: string,
	cwd: string,
	operations: BashOperations,
	options?: BashExecutorOptions,
): Promise<BashResult> {
	// The rolling buffer holds twice what the byte limit keeps, so tail truncation can find a line
	// boundary without holding the whole stream.
	const limits = resolveTruncationLimits(options?.limits);
	const outputChunks: string[] = [];
	let outputBytes = 0;
	let discardedOutput = false;
	const maxOutputBytes = limits.maxBytes * 2;

	let tempFile: OutputFileStream | undefined;
	let totalBytes = 0;
	let acceptingOutput = true;

	const ensureTempFile = () => {
		if (tempFile) return;
		tempFile = createOutputFileStream("nanopi-bash", ".log");
		for (const chunk of outputChunks) {
			tempFile.write(chunk);
		}
	};

	const decoder = new TextDecoder();
	// Unfinished escape sequence at the end of the previous chunk, completed by the next chunk.
	let pendingAnsi = "";

	const appendText = (rawText: string) => {
		// Sanitize: strip ANSI, replace binary garbage, normalize newlines
		const text = sanitizeBinaryOutput(stripAnsi(rawText)).replace(/\r/g, "");
		if (!text) {
			return;
		}

		// Start writing to temp file if exceeds threshold
		if (totalBytes > limits.maxBytes) {
			ensureTempFile();
		}

		tempFile?.write(text);

		// Keep rolling buffer
		outputChunks.push(text);
		outputBytes += text.length;
		while (outputBytes > maxOutputBytes && outputChunks.length > 1) {
			const removed = outputChunks.shift()!;
			outputBytes -= removed.length;
			discardedOutput = true;
		}

		// Stream to callback
		if (options?.onChunk) {
			options.onChunk(text);
		}
	};

	const onData = (data: Buffer) => {
		if (!acceptingOutput) return;
		totalBytes += data.length;
		const { complete, pending } = splitIncompleteAnsiSuffix(pendingAnsi + decoder.decode(data, { stream: true }));
		pendingAnsi = pending;
		appendText(complete);
	};

	const flushOutput = () => {
		const rest = pendingAnsi + decoder.decode();
		pendingAnsi = "";
		appendText(rest);
	};

	let exitCode: number | null = null;
	let cancelled: boolean;
	let truncationResult: ReturnType<typeof truncateTail>;
	let fileResult: OutputFileResult | undefined;
	try {
		try {
			({ exitCode } = await operations.exec(command, cwd, { onData, signal: options?.signal }));
		} catch (err) {
			// An aborted command still returns the output it produced so far
			if (!options?.signal?.aborted) {
				throw err;
			}
		}

		acceptingOutput = false;
		cancelled = options?.signal?.aborted ?? false;
		flushOutput();
		truncationResult = truncateTail(outputChunks.join(""), limits);
		if (truncationResult.truncated) {
			ensureTempFile();
		}
	} finally {
		acceptingOutput = false;
		fileResult = await tempFile?.close();
	}
	const truncated = discardedOutput || truncationResult.truncated;
	return {
		output: truncationResult.content,
		exitCode: cancelled ? undefined : (exitCode ?? undefined),
		cancelled,
		truncated,
		fullOutputPath: fileResult?.kind === "saved" ? fileResult.path : undefined,
		...(truncated && fileResult?.kind === "failed" ? { fullOutputError: fileResult.error } : {}),
	};
}
