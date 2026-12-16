/**
 * The editor's open files and caret, readable from a CLI session.
 *
 * The editor shell (the VS Code extension) owns a loopback listener and hands
 * its URL out as `NANOPI_IDE_ENDPOINT`; the snapshot is whatever the editor
 * says at the moment it is asked, so nothing here can go stale.
 *
 * Two ways to read it. `GET /ide/context` answers one snapshot, which is what a
 * session that just started does. `GET /ide/context/events` is an SSE stream
 * that pushes a new snapshot whenever the editor changes, so a running session
 * follows the user's tabs and caret without polling: `watchIdeContext` holds
 * the stream and keeps the latest snapshot, and `before_agent_start` reads it.
 *
 * A session with no endpoint (print mode, a subagent, an editor window that
 * never opened) has no editor state.
 */

/** One position in a file, zero-based. */
export interface IdePosition {
	line: number;
	character: number;
}

/** The caret, and the selected text when there is a selection. */
export interface IdeCursor {
	position: IdePosition;
	selection?: {
		start: IdePosition;
		end: IdePosition;
		/** The selected text, cut at `MAX_IDE_SELECTION_CHARS`. */
		text: string;
		truncated: boolean;
	};
}

/** What the editor's channel answers: the same shape the snapshot is normalized to. */
export interface IdeContextSnapshot {
	/** Workspace-relative paths of the files open in the editor, active file first, then editor tab order. */
	files: string[];
	/** The file the editor is showing, when it is one of `files`. */
	active?: string;
	/** Caret and selection of the active editor; absent when the editor has no caret to report. */
	cursor?: IdeCursor;
}

/** Past this many open files the list costs more prompt than it is worth. */
export const MAX_IDE_CONTEXT_FILES = 20;

/** The system prompt section the snapshot lands in, tagged `<ide_context>`. */
export const IDE_CONTEXT_SECTION = "ide_context";

/** The env var an embedded shell puts its channel URL in for the CLI child. */
export const IDE_ENDPOINT_ENV = "NANOPI_IDE_ENDPOINT";

/** How long one pull may take: the editor answers from memory, and a turn waits on this. */
const IDE_PULL_TIMEOUT_MS = 2_000;

/** Past this a selection is cut: a caret hint is not a file transfer. */
export const MAX_IDE_SELECTION_CHARS = 2_000;

function wholePosition(value: unknown): IdePosition | undefined {
	if (!value || typeof value !== "object") return undefined;
	const { line, character } = value as { line?: unknown; character?: unknown };
	if (typeof line !== "number" || typeof character !== "number") return undefined;
	if (!Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) return undefined;
	return { line, character };
}

function normalizeCursor(value: unknown): IdeCursor | undefined {
	if (!value || typeof value !== "object") return undefined;
	const record = value as { position?: unknown; selection?: unknown };
	const position = wholePosition(record.position);
	if (position === undefined) return undefined;
	const selection = record.selection;
	if (!selection || typeof selection !== "object") return { position };
	const range = selection as { start?: unknown; end?: unknown; text?: unknown; truncated?: unknown };
	const start = wholePosition(range.start);
	const end = wholePosition(range.end);
	if (start === undefined || end === undefined) return { position };
	if (start.line === end.line && start.character === end.character) return { position };
	const text = typeof range.text === "string" ? range.text.slice(0, MAX_IDE_SELECTION_CHARS) : "";
	return {
		position,
		selection: {
			start,
			end,
			text,
			truncated: range.truncated === true || (typeof range.text === "string" && range.text.length > text.length),
		},
	};
}

/** Validate what the channel answered; undefined when nothing usable arrived. */
export function normalizeIdeContext(value: unknown): IdeContextSnapshot | undefined {
	if (!value || typeof value !== "object") return undefined;
	const record = value as { files?: unknown; active?: unknown; cursor?: unknown };
	if (!Array.isArray(record.files)) return undefined;
	const files: string[] = [];
	for (const item of record.files) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (!trimmed || files.includes(trimmed)) continue;
		files.push(trimmed);
		if (files.length >= MAX_IDE_CONTEXT_FILES) break;
	}
	if (files.length === 0) return undefined;
	const active = typeof record.active === "string" ? record.active.trim() : undefined;
	const reported = active !== undefined && files.includes(active) ? active : undefined;
	// The caret belongs to the active file: a cursor with no active file names a
	// place the snapshot does not.
	const cursor = reported === undefined ? undefined : normalizeCursor(record.cursor);
	return {
		files,
		...(reported === undefined ? {} : { active: reported }),
		...(cursor === undefined ? {} : { cursor }),
	};
}

/** The prompt paragraph for one snapshot. */
export function formatIdeContext(snapshot: IdeContextSnapshot): string {
	const lines = ["Files the user has open in their editor, active file first, then editor tab order:"];
	for (const file of snapshot.files) lines.push(file === snapshot.active ? `- ${file} (active)` : `- ${file}`);
	const cursor = snapshot.cursor;
	if (cursor !== undefined && snapshot.active !== undefined) {
		// One-based, the way the editor's status bar shows a position: line 1 is
		// the first line of the file, and the model has to be able to open the
		// same place with a `read` call.
		const place = (position: IdePosition) => `line ${position.line + 1}, column ${position.character + 1}`;
		lines.push("", `Caret in ${snapshot.active}: ${place(cursor.position)}.`);
		const selection = cursor.selection;
		if (selection !== undefined) {
			lines.push(
				`Selected text (${place(selection.start)} to ${place(selection.end)}${selection.truncated ? ", cut short" : ""}):`,
			);
			for (const line of selection.text.split("\n")) lines.push(`> ${line}`);
		}
	}
	return lines.join("\n");
}

/**
 * The channel URL this process was started with, or undefined when no editor
 * started us. Only `http://127.0.0.1:<port>/?token=<uuid>` is accepted: a value
 * pointing anywhere else would send editor state off the machine.
 */
export function ideEndpointUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const raw = env[IDE_ENDPOINT_ENV]?.trim();
	if (!raw) return undefined;
	try {
		const url = new URL(raw);
		const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
		if (!loopback || (url.protocol !== "http:" && url.protocol !== "https:")) return undefined;
		if (!url.searchParams.get("token")) return undefined;
		return raw;
	} catch {
		return undefined;
	}
}

/**
 * Pull the editor's current snapshot. Never throws: a session with no editor,
 * a shell that has gone away and an unreachable port are all "no editor state",
 * which is the same thing as a session started by hand.
 */
export async function pullIdeContext(
	options: { env?: NodeJS.ProcessEnv; fetch?: typeof globalThis.fetch; timeoutMs?: number } = {},
): Promise<IdeContextSnapshot | undefined> {
	const endpoint = ideEndpointUrl(options.env ?? process.env);
	if (!endpoint) return undefined;
	const requestFetch = options.fetch ?? globalThis.fetch;
	try {
		const url = new URL(endpoint);
		// The token rides in the launch URL's query string; the request keeps it
		// there, which is what the channel checks.
		url.pathname = "/ide/context";
		const response = await requestFetch(url, {
			signal: AbortSignal.timeout(options.timeoutMs ?? IDE_PULL_TIMEOUT_MS),
		});
		if (!response.ok) return undefined;
		return normalizeIdeContext(await response.json());
	} catch {
		return undefined;
	}
}

/** The path of the push stream: the same snapshot, sent again on every change. */
const EVENTS_PATH = "/ide/context/events";
const IDE_DISCONNECT_GRACE_MS = 5_000;

/**
 * One parsed SSE frame from the snapshot stream, or undefined when the chunk
 * holds no complete frame yet. `data:` lines of one frame are joined with a
 * newline, the way the SSE spec reads them.
 *
 * A chunk can end mid-frame, so nothing is consumed unless the frame is
 * complete: the rest of a split frame stays in `rest` for the next read.
 */
export function readSseSnapshot(buffer: string): { snapshot: unknown; rest: string } | undefined {
	const breakIndex = buffer.indexOf("\n\n");
	if (breakIndex === -1) return undefined;
	const frame = buffer.slice(0, breakIndex);
	const rest = buffer.slice(breakIndex + 2);
	const data = frame
		.split("\n")
		.filter((line) => line.startsWith("data:"))
		.map((line) => line.slice("data:".length).replace(/^ /, ""));
	if (data.length === 0) return { snapshot: undefined, rest };
	try {
		return { snapshot: JSON.parse(data.join("\n")), rest };
	} catch {
		return { snapshot: undefined, rest };
	}
}

/** The reader `watchIdeContext` hands back: the latest snapshot and a way to stop following. */
export interface IdeWatch {
	/** Whether the stream has delivered at least one snapshot. */
	ready(): boolean;
	/** The latest snapshot; undefined when the editor reported nothing open (or nothing yet). */
	current(): IdeContextSnapshot | undefined;
	stop(): void;
}

/**
 * Follow the editor's snapshot stream for as long as this session runs.
 *
 * Returns a reader of the latest snapshot, or undefined when this process has
 * no editor endpoint. The stream is opened once and left open: a reconnect
 * after a failure backs off, and the last snapshot stays readable in between,
 * because a stream that dropped is not the editor closing its tabs.
 *
 * The reader is what `before_agent_start` calls: it never blocks, and returns
 * the same snapshot the pull would until a new one arrives.
 */
export function watchIdeContext(
	options: {
		env?: NodeJS.ProcessEnv;
		fetch?: typeof globalThis.fetch;
		disconnectGraceMs?: number;
		/** Test hook: called with the reader for scenarios that drive the stream. */
		onSnapshot?: (snapshot: IdeContextSnapshot | undefined) => void;
	} = {},
): IdeWatch {
	const endpoint = ideEndpointUrl(options.env ?? process.env);
	if (!endpoint) return { ready: () => false, current: () => undefined, stop: () => {} };
	const requestFetch = options.fetch ?? globalThis.fetch;
	let latest: IdeContextSnapshot | undefined;
	/** Whether any event arrived; `latest === undefined` alone means "editor has nothing open". */
	let received = false;
	let disconnectedAt: number | undefined;
	let stopped = false;
	let controller: AbortController | undefined;
	let retry: NodeJS.Timeout | undefined;
	let backoffMs = 500;

	const loop = async (): Promise<void> => {
		if (stopped) return;
		controller = new AbortController();
		const connectTimeout = setTimeout(() => controller?.abort(), IDE_PULL_TIMEOUT_MS);
		connectTimeout.unref();
		try {
			const url = new URL(endpoint);
			url.pathname = EVENTS_PATH;
			const response = await requestFetch(url, {
				signal: controller.signal,
				headers: { accept: "text/event-stream" },
			});
			if (!response.ok || response.body === null) throw new Error(`editor channel answered ${response.status}`);
			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				for (;;) {
					const frame = readSseSnapshot(buffer);
					if (frame === undefined) break;
					buffer = frame.rest;
					// A frame that carries no `data:` line, or a `data:` line that is
					// not JSON, is dropped whole: the buffer has moved past it and no
					// snapshot came of it.
					if (frame.snapshot === undefined) continue;
					latest = normalizeIdeContext(frame.snapshot);
					clearTimeout(connectTimeout);
					disconnectedAt = undefined;
					backoffMs = 500;
					received = true;
					options.onSnapshot?.(latest);
				}
			}
		} catch {
			// Brief interruptions preserve the last snapshot while the watcher reconnects.
		} finally {
			clearTimeout(connectTimeout);
		}
		disconnectedAt ??= Date.now();
		if (stopped) return;
		retry = setTimeout(() => {
			void loop();
		}, backoffMs);
		retry.unref();
		backoffMs = Math.min(backoffMs * 2, 30_000);
	};
	void loop();
	const ready = () =>
		!stopped &&
		received &&
		(disconnectedAt === undefined ||
			Date.now() - disconnectedAt < (options.disconnectGraceMs ?? IDE_DISCONNECT_GRACE_MS));
	return {
		ready,
		current: () => (ready() ? latest : undefined),
		stop: () => {
			stopped = true;
			if (retry !== undefined) clearTimeout(retry);
			controller?.abort();
		},
	};
}
