// Showing a pending file change in the editor's own diff view.
//
// The webui permission card draws a unified patch in the panel. That reads
// fine for a small change, but the editor has a diff editor, and the user
// reviews changes in that view all day. `vscode.diff` opens the two sides
// there; which layout that is stays the editor's own call —
// `diffEditor.renderSideBySide` with `diffEditor.useInlineViewWhenSpaceIsLimited`
// and its `renderSideBySideInlineBreakpoint` (both on by default, breakpoint
// 900 px) pick two columns when the column is wide enough and the inline view
// when it is not. The shell overrides neither setting, so a wide column gets
// two columns and a narrow one gets one, following the user's own preference.
//
// The right-hand side is the full new text, which the daemon hands over on
// demand (`GET /chat/permission/change`) instead of on every card event: the
// card's patch is cut at 60 000 characters, and a diff editor wants both texts.
// Both sides are text documents served by a `TextDocumentContentProvider`, so
// nothing is written to disk and the approval gate keeps holding the write.

import type { WebuiServer } from "./supervisor.ts";

/** The scheme of the virtual documents a change is diffed through. */
export const CHANGE_SCHEME = "nanopi-change";

/** What the daemon answers for one pending change card. */
export interface FileChangeText {
	path: string;
	before: string;
	after: string;
	created: boolean;
}

/** The name the two sides are shown under: the file's own name, so the tab reads like the file. */
export function changeTitle(path: string): string {
	const name = path.split(/[\\/]/u).at(-1) ?? path;
	return `${name} (NanoPi change)`;
}

/**
 * The left and right side of one change, as the path and query a document URI
 * is built from.
 *
 * The request id is in the query, so two cards for the same file cannot
 * overwrite each other's documents while both are open. The path keeps its
 * directory and extension, so the editor picks the file's language for syntax
 * highlighting.
 */
export function changeSides(
	change: FileChangeText,
	requestId: number,
): {
	left: { path: string; query: string };
	right: { path: string; query: string };
} {
	const path = change.path.startsWith("/") ? change.path : `/${change.path}`;
	return {
		left: { path, query: `before/${requestId}` },
		right: { path, query: `after/${requestId}` },
	};
}

/**
 * The key one provider stores a side's text under: the document URI's path and
 * query are the only things `provideTextDocumentContent` is handed.
 */
export function changeDocumentKey(path: string, query: string): string {
	return `${query}\u0000${path}`;
}

/**
 * Ask the daemon for both sides of one card's change. Never throws: an editor
 * that cannot reach the daemon (it went away, the card was answered) leaves the
 * diff unopened rather than showing a broken tab.
 */
export async function fetchFileChange(
	server: Pick<WebuiServer, "url">,
	identity: { sessionId: string; requestId: number },
	options: { fetch?: typeof globalThis.fetch } = {},
): Promise<FileChangeText | undefined> {
	const launch = new URL(server.url);
	const token = launch.searchParams.get("token") ?? "";
	if (!token) return undefined;
	const requestFetch = options.fetch ?? globalThis.fetch;
	const query = new URLSearchParams({ session_id: identity.sessionId, request_id: String(identity.requestId) });
	try {
		const response = await requestFetch(`${launch.origin}/chat/permission/change?${query}`, {
			headers: { authorization: `Bearer ${token}` },
		});
		if (!response.ok) return undefined;
		const data = (await response.json()) as { path?: unknown; before?: unknown; after?: unknown; created?: unknown };
		if (typeof data.path !== "string" || typeof data.before !== "string" || typeof data.after !== "string") {
			return undefined;
		}
		return { path: data.path, before: data.before, after: data.after, created: data.created === true };
	} catch {
		return undefined;
	}
}
