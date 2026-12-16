// Showing a pending file change in the editor's own diff view.
//
// The webui permission card draws a unified patch in the panel. That reads
// fine for a small change, but the editor has a diff editor, and the user
// reviews changes in that view all day. `vscode.diff` opens the two sides
// there; which layout that is stays the editor's own call —
// `diffEditor.renderSideBySide` with `diffEditor.useInlineViewWhenSpaceIsLimited`
// and its `renderSideBySideInlineBreakpoint` (both on by default, breakpoint
// 900 px) pick two columns when the column is wide enough and the inline view
// when it is not. The shell overrides neither setting.
//
// Both sides are virtual documents, so nothing is written to disk and the
// approval gate keeps holding the change. The right-hand side is made writable
// for the session, so the user can correct the change before accepting it; the
// text they leave in that buffer is what `nanopi.diff.accept` sends back, and
// the daemon substitutes it into the call's arguments — the same answer the
// card's own buttons send, with the approved text attached. `nanopi.diff.cancel`
// sends the rejection.

import type { WebuiServer } from "./supervisor.ts";

/** The scheme of the virtual documents a change is diffed through. */
export const CHANGE_SCHEME = "nanopi-change";

/** What the daemon answers for one pending change card. */
export interface FileChangeText {
	path: string;
	before: string;
	after: string;
	created: boolean;
	/**
	 * The id of the call this change belongs to. The accepted text is keyed by it,
	 * so a correction reaches the call even when the gate let it through without
	 * prompting, where there is no prompt answer to carry the text.
	 */
	callId?: string;
}

/** Who one opened diff belongs to: the card it was opened from. */
export interface ChangeIdentity {
	sessionId: string;
	requestId: number;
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
 * query are the only things a provider is handed.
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
	identity: ChangeIdentity,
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
		const data = (await response.json()) as {
			path?: unknown;
			before?: unknown;
			after?: unknown;
			created?: unknown;
			call_id?: unknown;
		};
		if (typeof data.path !== "string" || typeof data.before !== "string" || typeof data.after !== "string") {
			return undefined;
		}
		return {
			path: data.path,
			before: data.before,
			after: data.after,
			created: data.created === true,
			...(typeof data.call_id === "string" ? { callId: data.call_id } : {}),
		};
	} catch {
		return undefined;
	}
}

/** The answer the diff editor sends back for a pending card. */
export type ChangeAnswerDecision = "allow_once" | "deny";

/** The answer itself: accept or reject, plus the text the user accepted. */
export interface ChangeAnswer {
	decision: ChangeAnswerDecision;
	/**
	 * The right-hand text as the user left it, when they edited it. The tool runs
	 * on this text instead of the model's; absent means "what the model wrote".
	 *
	 * A reject carries it too: the call is refused either way, but the text the
	 * user fixed is filed under the call's id rather than discarded.
	 */
	content?: string;
	/**
	 * The left side of the diff the user approved: the file's text when the
	 * change was shown. The daemon refuses the accepted text if the file has
	 * changed since, instead of laying it over a version nobody saw.
	 */
	shown?: string;
}

/**
 * The text to send back with an approval, or undefined when the user left the
 * proposed text alone: an unchanged diff approves the model's own call.
 */
export function acceptedContent(proposed: string, edited: string): string | undefined {
	return edited === proposed ? undefined : edited;
}

/**
 * Answer the pending card a diff view belongs to.
 *
 * `allow_once` for accept: the change is approved for this call alone, because
 * the user approved the file in front of them, not the tool for the rest of the
 * session. `deny` for cancel; a corrected text rides along with either answer
 * and is filed under the call's id, which for a refusal means the call stays
 * refused and only the text is kept. Never throws: a card that is no longer
 * pending means the webview already answered it, and the diff is stale either
 * way.
 */
export async function answerPendingChange(
	server: Pick<WebuiServer, "url">,
	identity: ChangeIdentity,
	answer: ChangeAnswer,
	options: { fetch?: typeof globalThis.fetch } = {},
): Promise<boolean> {
	const launch = new URL(server.url);
	const token = launch.searchParams.get("token") ?? "";
	if (!token) return false;
	const body: Record<string, unknown> = {
		session_id: identity.sessionId,
		request_id: identity.requestId,
		decision: answer.decision,
	};
	if (answer.content !== undefined) body.content = answer.content;
	if (answer.shown !== undefined) body.shown = answer.shown;
	try {
		const response = await (options.fetch ?? globalThis.fetch)(`${launch.origin}/chat/permission`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
			body: JSON.stringify(body),
		});
		if (!response.ok) return false;
		const data = (await response.json()) as { success?: unknown };
		return data.success === true;
	} catch {
		return false;
	}
}

/** One opened diff: the document URIs the tab shows, and the card it answers. */
export interface OpenDiff {
	leftKey: string;
	rightKey: string;
	/**
	 * The right-hand document's path and query, kept as they were built: the
	 * provider's key joins them with a NUL, so reopening the document from the
	 * key would need a split whose order is easy to get wrong.
	 */
	right: { path: string; query: string };
	/** Workspace folder whose daemon serves the card, for the answer to go back to. */
	folder: string;
	identity: ChangeIdentity;
	title: string;
	/** The text the daemon proposed for the right-hand side, before the user edited it. */
	proposed: string;
	/**
	 * The left side of the diff: the file's text when the change was drawn. Sent
	 * back with the accepted text so the daemon can refuse it if the file on disk
	 * has moved since; absent means the daemon skips that check.
	 */
	before: string;
	/** The call this change belongs to, from the daemon's answer: the key the accepted text is filed under. */
	callId?: string;
}

/**
 * The opened diff views, keyed by the document keys of both sides so either
 * side's URI finds the tab.
 *
 * Entries are dropped when the diff is answered or the URIs are forgotten;
 * a tab the user closes by hand stays here until the next answer, which is
 * harmless: answering a card that the webview already answered is a no-op the
 * daemon reports as `success: false`.
 */
export class OpenDiffs {
	readonly #byDocument = new Map<string, OpenDiff>();

	add(diff: OpenDiff): void {
		this.#byDocument.set(diff.leftKey, diff);
		this.#byDocument.set(diff.rightKey, diff);
	}

	/** The diff one document URI belongs to, from either side. */
	find(documentKey: string): OpenDiff | undefined {
		return this.#byDocument.get(documentKey);
	}

	/** Forget one diff: both sides go, so its tab cannot answer a second time. */
	remove(diff: OpenDiff): void {
		this.#byDocument.delete(diff.leftKey);
		this.#byDocument.delete(diff.rightKey);
	}

	get size(): number {
		return this.#byDocument.size / 2;
	}
}

/**
 * Tell the daemon the text the user accepted for one call, without answering a
 * prompt.
 *
 * The gate does not always prompt: a tool allowed for the session, or a class
 * the model judged, lets the next call through without a card. An editor that
 * still has the change open from an earlier card can be corrected, and this is
 * how that text reaches the call — `answerPendingChange` would find no pending
 * prompt and drop it. Keyed by the `call_id` the card named.
 */
export async function sendAcceptedContent(
	server: Pick<WebuiServer, "url">,
	callId: string,
	content: string,
	sessionId: string,
	options: { fetch?: typeof globalThis.fetch; shown?: string } = {},
): Promise<boolean> {
	const launch = new URL(server.url);
	const token = launch.searchParams.get("token") ?? "";
	if (!token) return false;
	try {
		const response = await (options.fetch ?? globalThis.fetch)(`${launch.origin}/chat/permission/content`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
			body: JSON.stringify({
				session_id: sessionId,
				call_id: callId,
				content,
				...(options.shown === undefined ? {} : { shown: options.shown }),
			}),
		});
		if (!response.ok) return false;
		const data = (await response.json()) as { success?: unknown };
		return data.success === true;
	} catch {
		return false;
	}
}
