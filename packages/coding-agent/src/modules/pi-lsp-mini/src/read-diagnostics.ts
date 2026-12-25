import fs from "node:fs/promises";
import path from "node:path";
import { raceWithAbortSignal } from "../../../utils/abort.ts";
import { delay, formatDiagnostic } from "./manager.ts";
import type { EditDiagnosticsReport } from "./edit-diagnostics.ts";
import type { LspManager } from "./manager.ts";
import type { Diagnostic } from "./lsp-types.ts";
import type { ReadDiagnosticsSettings } from "./settings.ts";

export interface ReadDiagnosticsContext {
	cwd: string;
	signal?: AbortSignal;
}

/** Same shape as the post-edit report: `appendReport` puts both into a tool result. */
export type ReadDiagnosticsReport = EditDiagnosticsReport;

const NO_REPORT: ReadDiagnosticsReport = { lines: [], serverId: undefined };

/**
 * Attaches the errors a file already has to its read result.
 *
 * The read result is where the model looks at code for the first time in a
 * turn. Finding out afterwards, from a post-edit report or a failing test, that
 * the file it just read is already broken costs a whole extra round: it edits
 * on top of a broken file, or starts debugging a problem that predates it. One
 * paragraph in the same message is the whole fix.
 *
 * Three things keep it off the critical path:
 *
 * - One deadline covers the filesystem probes, opening the document, and
 *   waiting for diagnostics.
 * - A diagnostic pushed before the `didOpen` for this read describes whatever
 *   the server last saw, which may be an older version of the file. The
 *   revision gate takes the mark before opening and only accepts a report
 *   published after it, then waits up to `timeoutMs` for servers that publish
 *   on demand.
 * - Nothing here may fail the read: no server, a dead one, a file too large, or
 *   a timeout all mean "no report".
 */
export async function collectReadDiagnostics(
	manager: LspManager,
	context: ReadDiagnosticsContext,
	inputPath: string,
	settings: ReadDiagnosticsSettings,
): Promise<ReadDiagnosticsReport> {
	if (!settings.enabled || settings.timeoutMs === 0 || context.signal?.aborted) return NO_REPORT;

	const absolute = path.resolve(context.cwd, inputPath);
	try {
		const timeout = AbortSignal.timeout(Math.ceil(settings.timeoutMs));
		const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
		const stat = await raceWithAbortSignal(
			manager.remoteHost ? manager.remoteHost.stat(absolute, signal) : fs.stat(absolute),
			signal,
		);
		if (!stat.isFile() || stat.size > settings.maxFileBytes) return NO_REPORT;

		const mark = manager.markFor(absolute);
		const opened = await raceWithAbortSignal(manager.openFile({ cwd: context.cwd, signal }, absolute), signal);
		if (!opened) return NO_REPORT;

		const fresh = await waitForPublish(manager, absolute, mark, signal);
		if (context.signal?.aborted) return NO_REPORT;
		const kept: Diagnostic[] = [];
		for (const entry of fresh) {
			for (const diagnostic of entry.diagnostics) {
				if ((diagnostic.severity ?? 1) <= settings.maxSeverity) kept.push(diagnostic);
			}
		}
		if (kept.length === 0) return NO_REPORT;

		const label = path.relative(context.cwd, absolute) || path.basename(absolute);
		return {
			serverId: fresh[0]?.serverId,
			lines: [
				`LSP reports ${kept.length} existing error${kept.length > 1 ? "s" : ""} in ${label} (unrelated to any change you have not made yet):`,
				...kept.slice(0, settings.maxDiagnostics).map((diagnostic) => formatDiagnostic(diagnostic)),
			],
		};
	} catch {
		return NO_REPORT;
	}
}

/**
 * Waits for a publish newer than `mark`.
 *
 * A server that answers `didOpen` with a publish of the content it was already
 * holding would give a stale answer; the mark is what separates the two. One
 * fresh publish is enough to answer, because a server only publishes when it
 * has something to say about the document it just received: an empty list is
 * still a publish, so "clean" arrives through the same path as "broken".
 */
async function waitForPublish(
	manager: LspManager,
	file: string,
	mark: number,
	signal: AbortSignal,
): Promise<{ serverId: string; diagnostics: Diagnostic[] }[]> {
	while (!signal.aborted) {
		const fresh = manager.diagnosticsSince(file, mark);
		if (fresh.length > 0) return fresh;
		await delay(100, signal).catch(() => undefined);
	}
	return manager.diagnosticsSince(file, mark);
}
