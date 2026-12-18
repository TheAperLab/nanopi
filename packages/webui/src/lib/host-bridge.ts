import { type ContextItem, normalizeContextItem } from "@/lib/context";

/**
 * The editor-host bridge. In the VS Code webview the webui runs in an iframe
 * whose parent document is the extension's panel shell; this module speaks the
 * small message protocol the shell forwards to the extension host.
 */

export interface HostPayload {
	type: "nanopi:add-context" | "nanopi:terminal-picked" | "nanopi:host-ready" | "nanopi:host-probe";
	item?: unknown;
	requestId?: string;
	draftId?: string;
}

export function isEmbedded(): boolean {
	return typeof window !== "undefined" && window.parent !== window;
}

function editorHostOrigin(): string | undefined {
	if (!isEmbedded()) return undefined;
	const origin = window.location.ancestorOrigins?.[0] ||
		(document.referrer ? new URL(document.referrer).origin : undefined);
	if (origin && /^(?:vscode-webview:\/\/[a-z0-9-]+|https:\/\/[a-z0-9-]+\.(?:vscode-webview\.)?(?:vscode-cdn\.net|vscode-webview\.net))$/i.test(origin)) {
		return origin;
	}
}

export function postToHost(message: Record<string, unknown>): boolean {
	const origin = editorHostOrigin();
	if (!origin) return false;
	try {
		window.parent.postMessage(message, origin);
		return true;
	} catch {
		return false;
	}
}

type HostListener = (payload: HostPayload) => void;
const listeners = new Set<HostListener>();
let listening = false;
let requestCounter = 0;

function installListener(): void {
	const origin = editorHostOrigin();
	if (listening || !origin) return;
	listening = true;
	window.addEventListener("message", (event) => {
		if (event.source !== window.parent || event.origin !== origin) return;
		const data: unknown = event.data;
		if (!data || typeof data !== "object") return;
		const payload = data as HostPayload;
		if (payload.type !== "nanopi:add-context" && payload.type !== "nanopi:terminal-picked" &&
			payload.type !== "nanopi:host-ready" && payload.type !== "nanopi:host-probe") return;
		for (const listener of listeners) listener(payload);
	});
}

export function notifyEmbedReady(draftId: string): void {
	installListener();
	postToHost({ type: "nanopi:embed-ready", draftId });
}

export function onHostMessage(listener: HostListener): () => void {
	installListener();
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Open the editor's native picker and await its chosen snapshot. */
export function pickHostTerminal(draftId: string, signal: AbortSignal): Promise<ContextItem | undefined> {
	if (signal.aborted || !editorHostOrigin()) return Promise.resolve(undefined);
	const requestId = `terminal-${++requestCounter}-${Date.now().toString(36)}`;
	return new Promise((resolve) => {
		const finish = (item?: ContextItem) => {
			unsubscribe();
			signal.removeEventListener("abort", abort);
			resolve(item);
		};
		const abort = () => finish();
		const unsubscribe = onHostMessage((payload) => {
			if (payload.type === "nanopi:host-probe") {
				finish();
				return;
			}
			if (payload.type !== "nanopi:terminal-picked" || payload.requestId !== requestId || payload.draftId !== draftId) return;
			const item = normalizeContextItem(payload.item);
			finish(item?.kind === "terminal" ? item : undefined);
		});
		signal.addEventListener("abort", abort, { once: true });
		if (!postToHost({ type: "nanopi:pick-terminal", requestId, draftId })) finish();
	});
}
