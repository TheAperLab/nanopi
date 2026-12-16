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
// The left side is a snapshot and the right side is an editable draft.

import type { WebuiServer } from "./supervisor.ts";

/** The scheme of the virtual documents a change is diffed through. */
export const CHANGE_SCHEME = "nanopi-change";
const SNAPSHOT_APPROVAL_HEADER = "X-NanoPi-Snapshot-Approval";
export const UPDATE_FOR_SNAPSHOT_APPROVAL = "Update the NanoPi CLI to approve changes from VS Code.";

/** What the daemon answers for one pending change card. */
export interface FileChangeText {
	path: string;
	before: string;
	after: string;
	created: boolean;
	snapshotApproval: boolean;
	/** Call id for clients that stage a correction before answering. */
	callId?: string;
}

/** Who one opened diff belongs to: the card it was opened from. */
export interface ChangeIdentity {
	sessionId: string;
	requestId: number;
}

interface ChangeApproval extends ChangeIdentity {
	snapshotApproval: boolean;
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
 * The preview id isolates documents across server processes. The basename lets
 * VS Code pick the file's language for highlighting.
 */
export function changeSides(
	change: FileChangeText,
	diffId: string,
): {
	left: { path: string; query: string };
	right: { path: string; query: string };
} {
	const name = change.path.split(/[\\/]/u).at(-1) || "change.txt";
	return {
		left: { path: `/${diffId}/before/${name}`, query: "" },
		right: { path: `/${diffId}/after/${name}`, query: "" },
	};
}

/**
 * The key one provider stores a side's text under: the document URI's path and
 * query are the only things a provider is handed.
 */
export function changeDocumentKey(path: string, query: string): string {
	return `${query}\u0000${path}`;
}

/** Fetch the card's snapshot. A settled card returns undefined. Transport errors propagate. */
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
			signal: AbortSignal.timeout(5_000),
		});
		if (response.status === 404) return undefined;
		if (!response.ok) throw new Error(`could not load the preview (${response.status})`);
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
			snapshotApproval: response.headers.get(SNAPSHOT_APPROVAL_HEADER) === "1",
			...(typeof data.call_id === "string" ? { callId: data.call_id } : {}),
		};
	} catch (error) {
		throw new Error("could not load the preview from NanoPi", { cause: error });
	}
}

export async function changeStillPending(
	server: Pick<WebuiServer, "url">,
	identity: ChangeIdentity,
	options: { fetch?: typeof globalThis.fetch } = {},
): Promise<boolean> {
	const launch = new URL(server.url);
	const query = new URLSearchParams({ session_id: identity.sessionId, request_id: String(identity.requestId) });
	const response = await (options.fetch ?? globalThis.fetch)(`${launch.origin}/chat/permission/change?${query}`, {
		method: "HEAD",
		headers: { authorization: `Bearer ${launch.searchParams.get("token")}` },
		signal: AbortSignal.timeout(5_000),
	});
	return response.status !== 404 || response.headers.get(SNAPSHOT_APPROVAL_HEADER) !== "1";
}

/** The answer the diff editor sends back for a pending card. */
export type ChangeAnswerDecision = "allow_once" | "deny";

/** The answer itself: accept or reject, plus the text the user accepted. */
export interface ChangeAnswer {
	decision: ChangeAnswerDecision;
	/** The draft's text, when the user approved a correction. */
	content?: string;
}

/**
 * The text to send back with an approval, or undefined when the user left the
 * proposed text alone: an unchanged diff approves the model's own call.
 */
export function acceptedContent(proposed: string, edited: string, bom: string): string | undefined {
	return edited === proposed ? undefined : bom + edited;
}

/** An answered card and a settled card are distinct from a failed request. */
export async function answerPendingChange(
	server: Pick<WebuiServer, "url">,
	identity: ChangeApproval,
	answer: ChangeAnswer,
	options: { fetch?: typeof globalThis.fetch } = {},
): Promise<"answered" | "stale"> {
	if (!identity.snapshotApproval) throw new Error(UPDATE_FOR_SNAPSHOT_APPROVAL);
	const launch = new URL(server.url);
	const token = launch.searchParams.get("token") ?? "";
	if (!token) throw new Error("the Web UI server has no session token");
	const body: Record<string, unknown> = {
		session_id: identity.sessionId,
		request_id: identity.requestId,
		decision: answer.decision,
	};
	if (answer.content !== undefined) body.content = answer.content;
	const response = await (options.fetch ?? globalThis.fetch)(`${launch.origin}/chat/permission`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(5_000),
	});
	const data = (await response.json()) as { success?: unknown; code?: unknown; error?: unknown };
	if (response.ok && data.success === true) return "answered";
	if (data.code === "STALE_PERMISSION") return "stale";
	throw new Error(typeof data.error === "string" ? data.error : `the Web UI rejected the answer (${response.status})`);
}

/** One opened diff: the document URIs the tab shows, and the card it answers. */
export interface OpenDiff {
	leftKey: string;
	rightKey: string;
	left: { path: string; query: string };
	/** The right-hand draft's URI parts. */
	right: { path: string; query: string };
	/** Workspace folder whose daemon serves the card, for the answer to go back to. */
	folder: string;
	server: WebuiServer;
	identity: ChangeApproval;
	title: string;
	/** The text the daemon proposed for the right-hand side, before the user edited it. */
	initialText: string;
	/** The proposed file's BOM, independent of the in-memory document's encoding marker. */
	bom: string;
}

/** Live approvals indexed by both diff documents for editor commands. */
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

	*values(): IterableIterator<OpenDiff> {
		for (const [key, diff] of this.#byDocument) {
			if (key === diff.rightKey) yield diff;
		}
	}

	get size(): number {
		return this.#byDocument.size / 2;
	}
}

/** Stage text for the pending call without settling its card. */
export async function sendAcceptedContent(
	server: Pick<WebuiServer, "url">,
	callId: string,
	content: string,
	sessionId: string,
	options: { fetch?: typeof globalThis.fetch } = {},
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
			}),
		});
		if (!response.ok) return false;
		const data = (await response.json()) as { success?: unknown };
		return data.success === true;
	} catch {
		return false;
	}
}
