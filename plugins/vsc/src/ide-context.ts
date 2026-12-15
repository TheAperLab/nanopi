import type { WebuiServer } from "./supervisor.ts";

// The editor's open files, posted to the workspace's webui daemon so the model
// sees what the user is working in. The shell is a passenger here: it never
// starts a daemon to report context (a window with no panel and no completion
// stays quiet), and the daemon keeps the last snapshot it received and attaches
// it to the next turn's prompt.

/** Matches the daemon's `IdeContextSnapshot`; see `packages/extra/src/ide-context.ts`. */
export interface IdeContextSnapshot {
	files: string[];
	active?: string;
}

/** Past this the list is cut to the same length the daemon accepts. */
export const MAX_IDE_CONTEXT_FILES = 20;

/**
 * One snapshot from the editor's file paths, active file first and duplicates
 * dropped. Undefined when there is nothing to report (no file editor open), so
 * the caller can skip the request.
 */
export function buildIdeContext(files: readonly string[], active: string | undefined): IdeContextSnapshot | undefined {
	const known = [...new Set(files)];
	// A name the list does not carry is not a file the editor has open: the active
	// file is one entry of the list, not a second source.
	const reported = active !== undefined && known.includes(active) ? active : undefined;
	const ordered = (reported === undefined ? known : [reported, ...known.filter((file) => file !== reported)]).slice(
		0,
		MAX_IDE_CONTEXT_FILES,
	);
	if (ordered.length === 0) return undefined;
	return reported === undefined ? { files: ordered } : { files: ordered, active: reported };
}

/** Posts one snapshot. Never throws: context is best-effort, not part of any turn. */
export async function postIdeContext(
	server: Pick<WebuiServer, "url">,
	context: IdeContextSnapshot,
	options: { fetch?: typeof globalThis.fetch } = {},
): Promise<boolean> {
	const launch = new URL(server.url);
	const token = launch.searchParams.get("token") ?? "";
	if (!token) return false;
	const requestFetch = options.fetch ?? globalThis.fetch;
	try {
		const response = await requestFetch(`${launch.origin}/ide/context`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
			body: JSON.stringify(context),
		});
		return response.ok;
	} catch {
		return false;
	}
}
