/**
 * The editor's open files, readable from the CLI session the editor started.
 *
 * The direction is pull: an embedded shell (the VS Code extension) starts a
 * loopback listener before it spawns the CLI child, puts the URL in that
 * child's `NANOPI_IDE_ENDPOINT`, and answers `GET /ide/context` with the current
 * snapshot. A session reads it once per run, in `before_agent_start`, and
 * renders it as the `<ide_context>` prompt section.
 *
 * Nothing is stored here across turns: the snapshot is computed by the editor
 * when asked, so there is no expiry, no heartbeat and no "all tabs closed"
 * report to keep in sync. A session without the env var (a CLI typed by hand,
 * print mode, a subagent) has no editor state, which is the cost of the
 * one-way arrangement.
 */

/** What the editor's channel answers: the same shape the snapshot is normalized to. */
export interface IdeContextSnapshot {
	/** Workspace-relative paths of the files open in the editor, active file first, then editor tab order. */
	files: string[];
	/** The file the editor is showing, when it is one of `files`. */
	active?: string;
}

/** Past this many open files the list costs more prompt than it is worth. */
export const MAX_IDE_CONTEXT_FILES = 20;

/** The system prompt section the snapshot lands in, tagged `<ide_context>`. */
export const IDE_CONTEXT_SECTION = "ide_context";

/** The env var an embedded shell puts its channel URL in for the CLI child. */
export const IDE_ENDPOINT_ENV = "NANOPI_IDE_ENDPOINT";

/** How long one pull may take: the editor answers from memory, and a turn waits on this. */
const IDE_PULL_TIMEOUT_MS = 2_000;

/** Validate what the channel answered; undefined when nothing usable arrived. */
export function normalizeIdeContext(value: unknown): IdeContextSnapshot | undefined {
	if (!value || typeof value !== "object") return undefined;
	const record = value as { files?: unknown; active?: unknown };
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
	return active !== undefined && files.includes(active) ? { files, active } : { files };
}

/** The prompt paragraph for one snapshot. */
export function formatIdeContext(snapshot: IdeContextSnapshot): string {
	const lines = ["Files the user has open in their editor, active file first, then editor tab order:"];
	for (const file of snapshot.files) lines.push(file === snapshot.active ? `- ${file} (active)` : `- ${file}`);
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
