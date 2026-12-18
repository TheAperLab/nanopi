import { type ContextItemDraft, tailOf } from "@/lib/context";

/**
 * The editor-host bridge. In the VS Code webview the webui runs in an iframe
 * whose parent document is the extension's panel shell; this module speaks the
 * small message protocol the shell forwards to the extension host.
 */

export interface HostTerminal {
	id: string;
	name: string;
	cwd?: string;
	command?: string;
	exitCode?: number | null;
	output?: string;
	running?: boolean;
	active?: boolean;
	shellIntegration?: boolean;
}

export interface HostPayload {
	type: "nanopi:add-context" | "nanopi:terminals" | "nanopi:host-ready";
	item?: unknown;
	requestId?: string;
	terminals?: unknown;
}

export function isEmbedded(): boolean {
	return typeof window !== "undefined" && window.parent !== window;
}

export function postToHost(message: Record<string, unknown>): void {
	if (!isEmbedded()) return;
	window.parent.postMessage(message, "*");
}

type HostListener = (payload: HostPayload) => void;
const listeners = new Set<HostListener>();
let listening = false;
let requestCounter = 0;
const pendingTerminals = new Map<
	string,
	{ resolve: (terminals: HostTerminal[]) => void; timer: ReturnType<typeof setTimeout> }
>();

function parseTerminals(value: unknown): HostTerminal[] {
	if (!Array.isArray(value)) return [];
	const terminals: HostTerminal[] = [];
	for (const entry of value.slice(0, 40)) {
		if (!entry || typeof entry !== "object") continue;
		const raw = entry as Record<string, unknown>;
		if (typeof raw.id !== "string" || typeof raw.name !== "string") continue;
		terminals.push({
			id: raw.id,
			name: raw.name,
			...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
			...(typeof raw.command === "string" ? { command: raw.command } : {}),
			exitCode: typeof raw.exitCode === "number" && Number.isFinite(raw.exitCode) ? raw.exitCode : null,
			...(typeof raw.output === "string" ? { output: raw.output } : {}),
			running: raw.running === true,
			active: raw.active === true,
			shellIntegration: raw.shellIntegration === true,
		});
	}
	return terminals;
}

function installListener(): void {
	if (listening || !isEmbedded()) return;
	listening = true;
	window.addEventListener("message", (event) => {
		if (event.source !== window.parent) return;
		const data: unknown = event.data;
		if (!data || typeof data !== "object") return;
		const payload = data as HostPayload;
		if (payload.type !== "nanopi:add-context" && payload.type !== "nanopi:terminals" && payload.type !== "nanopi:host-ready") return;
		if (payload.type === "nanopi:terminals" && typeof payload.requestId === "string") {
			const pending = pendingTerminals.get(payload.requestId);
			if (pending) {
				clearTimeout(pending.timer);
				pendingTerminals.delete(payload.requestId);
				pending.resolve(parseTerminals(payload.terminals));
			}
		}
		for (const listener of listeners) listener(payload);
	});
}

export function notifyEmbedReady(): void {
	installListener();
	postToHost({ type: "nanopi:embed-ready" });
}

export function onHostMessage(listener: HostListener): () => void {
	installListener();
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Ask the extension host for its open terminals and their latest execution. */
export function requestHostTerminals(timeoutMs = 2_000): Promise<HostTerminal[]> {
	if (!isEmbedded()) return Promise.resolve([]);
	installListener();
	const requestId = `terminals-${++requestCounter}-${Date.now().toString(36)}`;
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			pendingTerminals.delete(requestId);
			resolve([]);
		}, timeoutMs);
		pendingTerminals.set(requestId, { resolve, timer });
		postToHost({ type: "nanopi:request-terminals", requestId });
	});
}

export function toTerminalContextItem(
	terminal: HostTerminal,
	source: "selection" | "output" = "output",
): ContextItemDraft {
	const output = tailOf(terminal.output ?? "");
	return {
		kind: "terminal",
		name: terminal.name,
		...(terminal.cwd ? { cwd: terminal.cwd } : {}),
		...(terminal.command ? { command: terminal.command } : {}),
		exitCode: typeof terminal.exitCode === "number" ? terminal.exitCode : null,
		output: output.text,
		running: terminal.running === true,
		source,
		truncated: output.truncated,
	};
}
