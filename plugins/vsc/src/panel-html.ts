import { randomBytes } from "node:crypto";

// The panel is a single iframe of the local webui. CSP is what makes that
// work: `frame-src` allows only the loopback origin the supervisor started.
//
// The document carries one small script of its own: a webview's iframe cannot
// reach the extension host except through a postMessage bridge in this
// document. It forwards the webui's permission-card diff request, ready
// announcement and terminal request with origin checks, and relays
// host-tagged payloads (queued context items, terminal snapshots) into the
// iframe. It never reads the iframe's URL, so the launch token stays out of a
// script context here. The iframe's own script is the webui's document and is
// subject to its own policy.

/** Origin of a webui launch URL, e.g. `http://127.0.0.1:5335`. */
export function webuiOrigin(url: string): string {
	const parsed = new URL(url);
	return `${parsed.protocol}//${parsed.host}`;
}

export interface PanelDocument {
	html: string;
	nonce: string;
}

function documentShell(nonce: string, csp: string, body: string): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>NanoPi</title>
<style nonce="${nonce}">
	html, body { margin: 0; padding: 0; height: 100%; background: var(--vscode-editor-background, #111); }
	body { font-family: var(--vscode-font-family, sans-serif); color: var(--vscode-foreground, #ccc); font-size: 13px; }
	#frame { border: 0; width: 100%; height: 100%; display: block; }
	.status {
		box-sizing: border-box;
		display: grid;
		align-content: center;
		justify-items: center;
		gap: 12px;
		min-height: 100%;
		padding: 16px;
		text-align: center;
	}
	.status p { margin: 0; max-width: min(100%, 32rem); overflow-wrap: anywhere; }
	.progress {
		width: 80px;
		height: 3px;
		overflow: hidden;
		border-radius: 2px;
		background: var(--vscode-widget-border, #555);
	}
	.progress::before {
		content: "";
		display: block;
		width: 50%;
		height: 100%;
		border-radius: inherit;
		background: var(--vscode-progressBar-background, currentColor);
		animation: progress 1.25s ease-in-out infinite alternate;
	}
	@keyframes progress { to { transform: translateX(100%); } }
	@media (prefers-reduced-motion: reduce) { .progress::before { animation: none; } }
	#retry {
		font: inherit;
		padding: 6px 14px;
		border: 1px solid var(--vscode-contrastBorder, transparent);
		border-radius: 8px;
		background: var(--vscode-button-background);
		color: var(--vscode-button-foreground);
		cursor: pointer;
	}
	#retry:hover { background: var(--vscode-button-hoverBackground); }
	#retry:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
</style>
</head>
<body>
${body}
</body>
</html>
`;
}

/**
 * The message type the webui posts to its parent to ask for a change to be
 * shown in the editor's diff view. The panel forwards it to the extension host.
 */
export const OPEN_DIFF_MESSAGE = "nanopi:open-diff";

/**
 * The bridge script: forwards one message shape from the webui's origin to the
 * extension host.
 *
 * Origin is checked against the exact webui origin, and so is the message
 * shape, because the panel is a webview that can end up with other frames in
 * it. Nothing else is forwarded, and a message from any other origin is dropped
 * without a reply.
 */
function scriptValue(value: string): string {
	return JSON.stringify(value).replace(/</g, "\\u003c");
}

function bridgeScript(webui: string, nonce: string, folderUri?: string): string {
	// `webui` is an origin built from a loopback URL and never carries a quote;
	// it still goes through `JSON.stringify` so no value can end the token.
	return `<script nonce="${nonce}">
(() => {
	const API = acquireVsCodeApi();
	${folderUri === undefined ? "" : `API.setState({ folderUri: ${scriptValue(folderUri)} });`}
	const ORIGIN = ${JSON.stringify(webui)};
	const TYPE = ${JSON.stringify(OPEN_DIFF_MESSAGE)};
	const FRAME = document.getElementById("frame");
	window.addEventListener("message", (event) => {
		const data = event.data;
		if (!data || typeof data !== "object" || !FRAME || !FRAME.contentWindow) return;
		if (event.source === FRAME.contentWindow) {
			if (event.origin !== ORIGIN) return;
			if (data.type === TYPE) {
				if (typeof data.sessionId !== "string" || typeof data.requestId !== "number") return;
				API.postMessage({ type: TYPE, sessionId: data.sessionId, requestId: data.requestId });
				return;
			}
			if (data.type === "nanopi:embed-ready" && typeof data.draftId === "string") {
				API.postMessage({ type: "nanopi:embed-ready", draftId: data.draftId });
				return;
			}
			if (data.type === "nanopi:pick-terminal" && typeof data.requestId === "string" && typeof data.draftId === "string") {
				API.postMessage({ type: "nanopi:pick-terminal", requestId: data.requestId, draftId: data.draftId });
			}
			if (data.type === "nanopi:context-received" && typeof data.requestId === "string" && typeof data.draftId === "string") {
				API.postMessage({ type: "nanopi:context-received", requestId: data.requestId, draftId: data.draftId, accepted: data.accepted === true });
			}
			return;
		}
		if (data.source !== "nanopi-host") return;
		FRAME.contentWindow.postMessage(data.payload, ORIGIN);
	});
})();
</script>`;
}

/** The webview document that hosts the webui in an iframe. */
export function buildPanelDocument(url: string, options?: { nonce?: string; folderUri?: string }): PanelDocument {
	const nonce = options?.nonce ?? randomBytes(16).toString("base64url");
	const origin = webuiOrigin(url);
	const csp = [
		"default-src 'none'",
		`frame-src ${origin}`,
		`style-src 'nonce-${nonce}'`,
		`script-src 'nonce-${nonce}'`,
	].join("; ");
	const body = `<iframe id="frame" title="NanoPi Web UI" src="${escapeAttribute(url)}" allow="clipboard-read; clipboard-write"></iframe>
${bridgeScript(origin, nonce, options?.folderUri)}`;
	return { html: documentShell(nonce, csp, body), nonce };
}

/** Shown while the child process is starting, before a URL exists. */
export function loadingDocument(options?: { nonce?: string; folderUri?: string }): PanelDocument {
	return statusDocument("Starting the NanoPi web UI…", { ...options, loading: true });
}

export function statusDocument(
	message: string,
	options?: { nonce?: string; folderUri?: string; retry?: boolean; loading?: boolean },
): PanelDocument {
	const nonce = options?.nonce ?? randomBytes(16).toString("base64url");
	const { folderUri, retry, loading } = options ?? {};
	const needsScript = folderUri !== undefined || retry;
	const csp = `default-src 'none'; style-src 'nonce-${nonce}'${needsScript ? `; script-src 'nonce-${nonce}'` : ""}`;
	const button = retry ? '<button id="retry" type="button">Retry</button>' : "";
	const progress = loading ? '<div class="progress" aria-hidden="true"></div>' : "";
	const script = needsScript
		? `<script nonce="${nonce}">
		const api = acquireVsCodeApi();
		${folderUri === undefined ? "" : `api.setState({ folderUri: ${scriptValue(folderUri)} });`}
		document.getElementById("retry")?.addEventListener("click", () => api.postMessage({ type: "retry" }));
	</script>`
		: "";
	return {
		html: documentShell(
			nonce,
			csp,
			`<main class="status"><p role="status">${escapeAttribute(message)}</p>${progress}${button}</main>${script}`,
		),
		nonce,
	};
}

function escapeAttribute(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
